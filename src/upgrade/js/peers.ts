/**
 * Which release of a third-party library goes with a framework release, read
 * from the library's own peer ranges in the registry — ADR-0050. Shared by
 * the Angular and React hops: only which peers tie a library to the
 * framework, and what version each will have after the hop, differ.
 */

import semver from 'semver';

import { admits, releases, type Packument, type Release } from './registry.js';

export interface PeerRule {
  /** A peer that ties a library to the framework (`@angular/*`; `react`, `react-dom`). */
  tied: (peer: string) => boolean;
  /** The version that peer will have after the hop; null when it is not known (then it is not checked). */
  after: (peer: string) => string | null;
  /** Among the releases that fit, prefer one this accepts too (e.g. the installed RxJS). */
  prefer?: (release: Release) => boolean;
  /** Peer ranges of a chosen release the project does not meet yet, for the report. */
  alsoNeeds?: (release: Release) => string[];
  /** The peer named when a library is held. */
  main: string;
}

export type LibraryMove =
  | { kind: 'untied' }
  | { kind: 'fits' }
  | { kind: 'move'; to: string; alsoNeeds: string[] }
  | { kind: 'held'; peer: string };

function tiedPeers(release: Release, rule: PeerRule): Array<[string, string]> {
  return Object.entries(release.peerDependencies ?? {}).filter(([peer]) => rule.tied(peer));
}

/** Every tied peer of `release` admits that peer's version after the hop. */
export function admitsAfter(release: Release, rule: PeerRule): boolean {
  return tiedPeers(release, rule).every(([peer, range]) => {
    const version = rule.after(peer);
    return version === null || admits(range, version);
  });
}

/**
 * The lowest release at or above `installed` whose tied peers admit the
 * framework after the hop: the smallest change the facts allow. A library
 * whose installed release names no tied peer is not tied to the framework.
 */
export function moveFor(packument: Packument, installed: string, rule: PeerRule): LibraryMove {
  const now = packument.versions[installed];
  if (now === undefined || tiedPeers(now, rule).length === 0) return { kind: 'untied' };
  if (admitsAfter(now, rule)) return { kind: 'fits' };
  const later = releases(packument).filter((release) => semver.gte(release.version, installed) && admitsAfter(release, rule));
  const chosen = (rule.prefer ? later.find(rule.prefer) : undefined) ?? later[0];
  if (chosen === undefined) {
    const newest = releases(packument).at(-1);
    const peers = newest ? tiedPeers(newest, rule) : [];
    return { kind: 'held', peer: (peers.find(([peer]) => peer === rule.main) ?? peers[0])?.[1] ?? '' };
  }
  return { kind: 'move', to: chosen.version, alsoNeeds: rule.alsoNeeds?.(chosen) ?? [] };
}

/** The newest release whose tied peers admit the framework after the hop; null when none does. */
export function newestFor(packument: Packument, rule: PeerRule): Release | null {
  return releases(packument)
    .filter((release) => admitsAfter(release, rule))
    .at(-1) ?? null;
}

/**
 * Packages of one scope released together (`@fullcalendar/angular` with
 * `@fullcalendar/core`, `daygrid`, …) move together: when a companion leaves
 * its major, every sibling installed on that same major moves to the newest
 * release of the companion's new major. Left behind, a sibling breaks the
 * build inside the companion (it imports names the old major lacks).
 */
export async function scopeSiblings(
  versions: Map<string, string>,
  companions: Array<{ name: string; from: string; to: string }>,
  registry: (name: string) => Promise<Packument | null>,
  skip: (name: string) => boolean,
): Promise<Array<{ name: string; from: string; to: string; alsoNeeds: string[] }>> {
  const moved = new Set(companions.map((companion) => companion.name));
  const siblings: Array<{ name: string; from: string; to: string; alsoNeeds: string[] }> = [];
  for (const companion of companions) {
    const scope = /^(@[^/]+)\//.exec(companion.name)?.[1];
    if (scope === undefined || semver.major(companion.from) === semver.major(companion.to)) continue;
    for (const [name, version] of versions) {
      if (!name.startsWith(`${scope}/`) || moved.has(name) || skip(name) || semver.valid(version) === null) continue;
      if (semver.major(version) !== semver.major(companion.from)) continue;
      const packument = await registry(name);
      // The companion's own version when the sibling has it (lockstep releases), else the newest of that major.
      const inMajor = packument === null ? [] : releases(packument).filter((release) => semver.major(release.version) === semver.major(companion.to));
      const target = inMajor.find((release) => release.version === companion.to) ?? inMajor.at(-1);
      if (target === undefined) continue;
      siblings.push({ name, from: version, to: target.version, alsoNeeds: [] });
      moved.add(name);
      versions.set(name, target.version);
    }
  }
  return siblings;
}
