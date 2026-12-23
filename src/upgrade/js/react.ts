/**
 * React upgrades, one major at a time — ADR-0051. A hop sets react and
 * react-dom (and their companions: types, test renderer, react-is) to the
 * newest release of the next major, runs the React team's codemods for that
 * major, and moves each third-party library to the lowest release whose
 * react/react-dom peer ranges admit it. The codemods are pinned so a run is
 * reproducible, and run without any approval to send code anywhere.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import semver from 'semver';

import { moveFor, newestFor, scopeSiblings, type PeerRule } from './peers.js';
import { installedVersion, JsUpgradeError, type JsProject } from './project.js';
import { latestInMajor, releases, type Packument, type Registry, type Release } from './registry.js';

/** Moved with react itself, to the same major. */
export const REACT_SET = ['react', 'react-dom', 'react-test-renderer', 'react-is', '@types/react', '@types/react-dom', '@types/react-test-renderer', '@types/react-is'];

/** Upgraded on their own paths, never as a peer companion. */
const OWN_PATH = new Set(['next', 'react-scripts', 'eslint-config-next', '@next/eslint-plugin-next']);

/** The codemod versions a run uses: pinned, like the OpenRewrite recipes. */
export const TYPES_REACT_CODEMOD = 'types-react-codemod@3.5.3';
export const CODEMOD_CLI = 'codemod@2.2.1';

export interface Codemod {
  /** What the report says it does. */
  what: string;
  /** argv, run in the project directory; `{src}` is the source folder. */
  command: string[];
}

export interface ReactHop {
  from: number;
  to: number;
  /** The react release the hop lands on. */
  landing: string;
  /** React declares no engines: the project's own range (.nvmrc, engines.node), or any. */
  node: { target: string; current: string | null };
  /** Packages of the React set, to their release in the new major. */
  set: Array<{ name: string; from: string; to: string }>;
  codemods: Codemod[];
  /** React 18's root API, rewritten in the entry files by upgradepilot itself (react-root.ts). */
  rootApi: boolean;
  companions: Array<{ name: string; from: string; to: string; alsoNeeds: string[] }>;
  held: Array<{ name: string; version: string; peer: string }>;
}

export interface ReactFacts {
  react: string;
  major: number;
  /** Next.js and Create React App have their own upgrade paths. */
  next: string | null;
  reactScripts: string | null;
  typescript: boolean;
}

export function readReact(project: JsProject): ReactFacts | null {
  const react = installedVersion(project.dir, 'react');
  if (react === null || semver.valid(react) === null) return null;
  return {
    react,
    major: semver.major(react),
    next: installedVersion(project.dir, 'next'),
    reactScripts: installedVersion(project.dir, 'react-scripts'),
    typescript: project.dependencies.some((dep) => dep.name === 'typescript') || existsSync(join(project.dir, 'tsconfig.json')),
  };
}

/** The folder the codemods run on: src/ when there is one (app/ and pages/ for Next.js). */
export function sourceDirs(dir: string): string[] {
  const found = ['src', 'app', 'pages', 'components'].filter((name) => existsSync(join(dir, name)));
  return found.length > 0 ? found : ['.'];
}

function codemodsFor(major: number, facts: ReactFacts, sources: string[]): Codemod[] {
  const types = facts.typescript;
  const codemods: Codemod[] = [];
  if (major === 18 && types) {
    codemods.push({ what: 'types-react-codemod preset-18 (implicit children, deprecated types)', command: ['npx', '-y', TYPES_REACT_CODEMOD, 'preset-18', ...sources, '--yes'] });
  }
  if (major === 19) {
    codemods.push({
      what: 'react/19/migration-recipe (ReactDOM.render, string refs, act import, useFormState, propTypes)',
      command: ['npx', '-y', CODEMOD_CLI, 'run', 'react/19/migration-recipe', '--allow-dirty', '--disable-analytics', ...sources.flatMap((source) => ['--target', source])],
    });
    if (types) codemods.push({ what: 'types-react-codemod preset-19 (removed types, ref callbacks)', command: ['npx', '-y', TYPES_REACT_CODEMOD, 'preset-19', ...sources, '--yes'] });
  }
  return codemods;
}

export async function planReact(project: JsProject, targetMajor: number, registry: Registry): Promise<{ facts: ReactFacts; hops: ReactHop[] } | null> {
  const facts = readReact(project);
  if (facts === null) return null;
  const reactPackument = await registry('react');
  if (reactPackument === null) throw new JsUpgradeError('the registry did not answer for react; check the network or the registry in .npmrc.');
  const newest = releases(reactPackument).at(-1);
  if (newest !== undefined && targetMajor > semver.major(newest.version)) {
    throw new JsUpgradeError(`React ${targetMajor} is not released yet; the newest release is ${newest.version}. Use --to react@${semver.major(newest.version)}.`);
  }

  const versions = new Map<string, string>();
  for (const dep of project.dependencies) {
    const installed = installedVersion(project.dir, dep.name);
    if (installed !== null) versions.set(dep.name, installed);
  }
  const sources = sourceDirs(project.dir);
  const hops: ReactHop[] = [];
  let current = facts.major;
  for (let major = facts.major + 1; major <= targetMajor; major += 1) {
    const landing = latestInMajor(reactPackument, major);
    // React skipped no majors after 16, but a registry may lack one.
    if (landing === null) continue;
    const set: ReactHop['set'] = [];
    for (const name of REACT_SET) {
      const from = versions.get(name);
      if (from === undefined) continue;
      const packument = await registry(name);
      const to = packument === null ? null : latestInMajor(packument, major);
      if (to === null) continue;
      set.push({ name, from, to: to.version });
      versions.set(name, to.version);
    }
    const rule = reactRule(landing.version);
    const companions: ReactHop['companions'] = [];
    const held: ReactHop['held'] = [];
    for (const [name, version] of [...versions]) {
      if (REACT_SET.includes(name) || OWN_PATH.has(name)) continue;
      const packument = await registry(name);
      if (packument === null) continue;
      const move = moveFor(packument, version, rule);
      if (move.kind === 'held') held.push({ name, version, peer: move.peer });
      if (move.kind !== 'move') continue;
      companions.push({ name, from: version, to: move.to, alsoNeeds: move.alsoNeeds });
      versions.set(name, move.to);
    }
    companions.push(...(await scopeSiblings(versions, companions, registry, (name) => REACT_SET.includes(name) || OWN_PATH.has(name))));
    hops.push({ from: current, to: major, landing: landing.version, node: { target: declaredNode(project) ?? '*', current: null }, set, codemods: codemodsFor(major, facts, sources), rootApi: major === 18, companions, held });
    current = major;
  }
  return { facts, hops };
}

/** The Node a project says it runs on: .nvmrc or .node-version (a major or a version), else engines.node. */
export function declaredNode(project: JsProject): string | null {
  for (const file of ['.nvmrc', '.node-version']) {
    const path = join(project.dir, file);
    if (!existsSync(path)) continue;
    const text = readFileSync(path, 'utf8').trim().replace(/^v/, '');
    if (/^\d+$/.test(text)) return `^${text}.0.0`;
    if (semver.valid(text) !== null) return `^${semver.major(text)}.0.0`;
  }
  const engines = (project.manifest['engines'] as Record<string, unknown> | undefined)?.['node'];
  return typeof engines === 'string' ? engines : null;
}

function reactRule(react: string): PeerRule {
  return { tied: (peer) => peer === 'react' || peer === 'react-dom', after: () => react, main: 'react' };
}

/** The newest release of a library whose react/react-dom peers admit `react`. */
export function newestForReact(packument: Packument, react: string): Release | null {
  return newestFor(packument, reactRule(react));
}

/** Entry files that may call the legacy root API: those importing react-dom in the source folders. */
export function entryCandidates(dir: string, files: string[]): string[] {
  return files.filter((file) => /\.(jsx?|tsx?)$/.test(file) && /from\s+['"]react-dom['"]/.test(readFileSync(join(dir, file), 'utf8')));
}
