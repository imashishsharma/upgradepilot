/**
 * Angular upgrades, one major at a time — ADR-0050. `ng update` moves the
 * Angular packages and runs their migrations; it does not move third-party
 * libraries, which pin Angular through their peer ranges. For each hop the
 * plan reads, from the registry, the lowest release of each such library
 * whose peer ranges admit the new Angular. A library with no such release is
 * held: left as it is, named, and judged by the build.
 */

import semver from 'semver';

import { installedVersion, JsUpgradeError, type JsProject } from './project.js';
import { admits, latestInMajor, releases, type Packument, type Registry, type Release } from './registry.js';

/** Packages `ng update` moves with @angular/core and @angular/cli. */
export function inAngularFamily(name: string): boolean {
  return name.startsWith('@angular/') || name.startsWith('@angular-devkit/') || name === '@schematics/angular' || name === '@ngtools/webpack';
}

/** Released with core but updated on their own: they can lag behind it. */
const MATERIAL = ['@angular/cdk', '@angular/material', '@angular/material-moment-adapter', '@angular/material-luxon-adapter', '@angular/material-date-fns-adapter'];

export interface AngularFacts {
  core: string;
  major: number;
}

export function readAngular(project: JsProject): AngularFacts | null {
  const core = installedVersion(project.dir, '@angular/core');
  if (core === null || semver.valid(core) === null) return null;
  return { core, major: semver.major(core) };
}

export interface Companion {
  name: string;
  from: string;
  to: string;
  /** Peer ranges of `to` the project does not meet yet (e.g. rxjs), for the report. */
  alsoNeeds: string[];
}

export interface Held {
  name: string;
  version: string;
  /** What its newest release asks of Angular. */
  peer: string;
}

export interface Hop {
  from: number;
  to: number;
  /** The @angular/core release the hop lands on. */
  core: string;
  /** engines.node of that release, and of the one moved from. */
  node: { target: string; current: string | null };
  /** Arguments for `ng update`. */
  update: string[];
  companions: Companion[];
  held: Held[];
}

function angularPeers(release: Release): Array<[string, string]> {
  return Object.entries(release.peerDependencies ?? {}).filter(([name]) => name.startsWith('@angular/'));
}

/**
 * Every @angular/* peer of `release` admits the version that package will
 * have after the hop: core's for the framework packages, Material's own for
 * Material and the CDK. A release that names no Angular peer is not tied to
 * one; the build judges it.
 */
function admitsAngular(release: Release, after: (peer: string) => string | null): boolean {
  return angularPeers(release).every(([peer, range]) => {
    const version = after(peer);
    return version === null || admits(range, version);
  });
}

/**
 * The hops from the installed Angular to `targetMajor`, each with its
 * companions. Libraries are read at their installed version; a companion
 * moved in one hop is read at its new version in the next.
 */
export async function planAngular(project: JsProject, targetMajor: number, registry: Registry): Promise<{ facts: AngularFacts; hops: Hop[] } | null> {
  const facts = readAngular(project);
  if (facts === null) return null;
  const corePackument = await registry('@angular/core');
  if (corePackument === null) throw new JsUpgradeError('the registry did not answer for @angular/core; check the network or the registry in .npmrc.');
  const newest = releases(corePackument).at(-1);
  if (newest !== undefined && targetMajor > semver.major(newest.version)) {
    throw new JsUpgradeError(`Angular ${targetMajor} is not released yet; the newest release is ${newest.version}. Use --to angular@${semver.major(newest.version)}.`);
  }

  // name → version as the plan goes: installed first, then as each hop leaves it.
  const versions = new Map<string, string>();
  for (const dep of project.dependencies) {
    const installed = installedVersion(project.dir, dep.name);
    if (installed !== null) versions.set(dep.name, installed);
  }
  const rxjs = versions.get('rxjs') ?? null;

  const hops: Hop[] = [];
  let currentCore = facts.core;
  for (let major = facts.major + 1; major <= targetMajor; major += 1) {
    const landing = latestInMajor(corePackument, major);
    if (landing === null) throw new JsUpgradeError(`the registry has no release of @angular/core ${major}.`);
    const update = [`@angular/core@${major}`, `@angular/cli@${major}`];
    const companions: Companion[] = [];
    const held: Held[] = [];

    // Material and the CDK land on the hop's major, whether ng update moves them or they lagged.
    const materialAfter = new Map<string, string>();
    for (const name of MATERIAL) {
      if (!versions.has(name)) continue;
      const packument = await registry(name);
      const release = packument === null ? null : latestInMajor(packument, major);
      if (release !== null) materialAfter.set(name, release.version);
    }
    const after = (peer: string) => (MATERIAL.includes(peer) ? (materialAfter.get(peer) ?? versions.get(peer) ?? null) : landing.version);

    for (const [name, version] of [...versions]) {
      if (name === '@angular/core' || name === '@angular/cli') continue;
      if (MATERIAL.includes(name)) {
        const to = materialAfter.get(name);
        if (semver.major(version) === semver.major(currentCore)) {
          // In step with core: ng update moves it and runs its migrations.
          if (name === '@angular/material' || name === '@angular/cdk') update.push(`${name}@${major}`);
        } else if (to !== undefined) {
          companions.push({ name, from: version, to, alsoNeeds: [] });
        } else {
          held.push({ name, version, peer: `no ${major}.x release` });
          continue;
        }
        if (to !== undefined) versions.set(name, to);
        continue;
      }
      if (inAngularFamily(name)) continue;

      const packument = await registry(name);
      if (packument === null) continue;
      const now = packument.versions[version];
      if (now === undefined || angularPeers(now).length === 0) continue; // not tied to Angular
      if (admitsAngular(now, after)) continue;

      const later = releases(packument).filter((release) => semver.gte(release.version, version) && admitsAngular(release, after));
      const fits = (release: Release) => rxjs === null || release.peerDependencies?.['rxjs'] === undefined || admits(release.peerDependencies['rxjs'], rxjs);
      const chosen = later.find(fits) ?? later[0];
      if (chosen === undefined) {
        const newest = releases(packument).at(-1);
        const peers = newest ? angularPeers(newest) : [];
        held.push({ name, version, peer: (peers.find(([peer]) => peer === '@angular/core') ?? peers[0])?.[1] ?? '' });
        continue;
      }
      const alsoNeeds = Object.entries(chosen.peerDependencies ?? {})
        .filter(([peer, range]) => peer === 'rxjs' && rxjs !== null && !admits(range, rxjs))
        .map(([peer, range]) => `${peer} ${range}`);
      companions.push({ name, from: version, to: chosen.version, alsoNeeds });
      versions.set(name, chosen.version);
    }
    for (const name of [...versions.keys()]) {
      if (inAngularFamily(name) && !MATERIAL.includes(name)) versions.set(name, landing.version);
    }

    hops.push({
      from: semver.major(currentCore),
      to: major,
      core: landing.version,
      node: { target: landing.engines?.['node'] ?? '*', current: corePackument.versions[currentCore]?.engines?.['node'] ?? null },
      update,
      companions,
      held,
    });
    currentCore = landing.version;
  }
  return { facts, hops };
}

/** The newest release of a library whose Angular peers all admit `core`; null when none does. */
export function newestAdmitting(packument: Packument, core: string): Release | null {
  return releases(packument)
    .filter((release) => admitsAngular(release, () => core))
    .at(-1) ?? null;
}
