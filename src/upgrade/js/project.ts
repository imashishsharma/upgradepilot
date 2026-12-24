/**
 * Facts about a JavaScript project the JS upgrade agent works on — ADR-0050:
 * its manifest, its package manager (from the lockfile), and the version of
 * each direct dependency actually installed, read from node_modules rather
 * than from the range in package.json.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

/** A JS upgrade cannot start or continue, for a reason a person can act on. */
export class JsUpgradeError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JsUpgradeError';
  }
}

export type PackageManager = 'npm' | 'yarn' | 'yarn-berry' | 'pnpm';

export interface Dependency {
  name: string;
  range: string;
  dev: boolean;
}

export interface JsProject {
  /** Absolute path of the directory holding package.json. */
  dir: string;
  manifest: Record<string, unknown>;
  dependencies: Dependency[];
  packageManager: PackageManager;
  scripts: Record<string, string>;
}

export function readJsProject(dir: string): JsProject | null {
  const path = join(dir, 'package.json');
  if (!existsSync(path)) return null;
  const manifest = JSON.parse(readFileSync(path, 'utf8')) as Record<string, unknown>;
  const dependencies: Dependency[] = [];
  for (const [section, dev] of [
    ['dependencies', false],
    ['devDependencies', true],
  ] as const) {
    const entries = manifest[section];
    if (entries === null || typeof entries !== 'object') continue;
    for (const [name, range] of Object.entries(entries as Record<string, unknown>)) {
      if (typeof range === 'string') dependencies.push({ name, range, dev });
    }
  }
  const scripts = (manifest['scripts'] ?? {}) as Record<string, string>;
  return { dir, manifest, dependencies, packageManager: packageManagerOf(dir), scripts };
}

export function packageManagerOf(dir: string): PackageManager {
  if (existsSync(join(dir, 'pnpm-lock.yaml'))) return 'pnpm';
  if (existsSync(join(dir, 'yarn.lock'))) {
    // Berry lockfiles open with a __metadata block; v1 with a comment header.
    return readFileSync(join(dir, 'yarn.lock'), 'utf8').includes('__metadata:') ? 'yarn-berry' : 'yarn';
  }
  return 'npm';
}

/** The version installed in node_modules, or null when it is not installed there. */
export function installedVersion(dir: string, name: string): string | null {
  const path = join(dir, 'node_modules', name, 'package.json');
  if (!existsSync(path)) return null;
  try {
    const version = (JSON.parse(readFileSync(path, 'utf8')) as { version?: unknown }).version;
    return typeof version === 'string' ? version : null;
  } catch {
    return null;
  }
}

/** The peer ranges the project's other installed dependencies declare on `name`. */
export function peerRangesOn(dir: string, name: string, dependencies: Dependency[]): string[] {
  return peerHolders(dir, name, dependencies).map((holder) => holder.range);
}

/** The installed packages that declare a peer range on `name`, with that range. */
export function peerHolders(dir: string, name: string, dependencies: Dependency[]): Array<{ by: string; range: string }> {
  const ranges: Array<{ by: string; range: string }> = [];
  for (const dependency of dependencies) {
    if (dependency.name === name) continue;
    const path = join(dir, 'node_modules', dependency.name, 'package.json');
    if (!existsSync(path)) continue;
    try {
      const range = (JSON.parse(readFileSync(path, 'utf8')) as { peerDependencies?: Record<string, string> }).peerDependencies?.[name];
      if (range !== undefined) ranges.push({ by: dependency.name, range });
    } catch {
      // an unreadable manifest declares nothing
    }
  }
  return ranges;
}

/** The command that installs from the manifest, for this package manager. */
export function installCommand(manager: PackageManager, options: { legacyPeerDeps?: boolean } = {}): string[] {
  switch (manager) {
    case 'pnpm':
      return ['pnpm', 'install', '--no-frozen-lockfile'];
    case 'yarn':
      return ['yarn', 'install', '--non-interactive', '--no-progress'];
    case 'yarn-berry':
      return ['yarn', 'install'];
    case 'npm':
      return ['npm', 'install', '--no-audit', '--no-fund', ...(options.legacyPeerDeps ? ['--legacy-peer-deps'] : [])];
  }
}

/**
 * Set one dependency's range in package.json text, in whichever of
 * dependencies/devDependencies declares it, keeping the file's formatting.
 * The range keeps the original's prefix (`^`, `~` or none). Null when the
 * dependency is not declared there.
 */
export function setDependencyVersion(text: string, name: string, version: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  let changed = false;
  const next = text.replace(/"(dependencies|devDependencies)"\s*:\s*\{[^}]*\}/g, (section) =>
    section.replace(new RegExp(`("${escaped}"\\s*:\\s*")([~^]?)[^"]*(")`), (_m, open: string, prefix: string, close: string) => {
      changed = true;
      return `${open}${prefix}${version}${close}`;
    }),
  );
  return changed ? next : null;
}

/**
 * Replace one dependency with another in package.json text — a library for
 * its maintained fork — in the same section and position, with a `^` range.
 * Null when `from` is not declared there.
 */
export function replaceDependency(text: string, from: string, to: string, version: string): string | null {
  const escaped = from.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  let changed = false;
  const next = text.replace(/"(dependencies|devDependencies)"\s*:\s*\{[^}]*\}/g, (section) =>
    section.replace(new RegExp(`"${escaped}"(\\s*:\\s*)"[^"]*"`), (_m, colon: string) => {
      changed = true;
      return `"${to}"${colon}"^${version}"`;
    }),
  );
  return changed ? next : null;
}

/**
 * Remove the entries `ng update` added for a package the project already
 * declared in the other section: a stale second range that decides what is
 * installed (@angular/material ^16 added to dependencies while devDependencies
 * moved to ^17). Only a package declared in exactly one section before is
 * touched. Null when nothing was added that way.
 */
export function removeAddedDuplicates(before: string, after: string): { text: string; removed: string[] } | null {
  type Manifest = { dependencies?: Record<string, string>; devDependencies?: Record<string, string> };
  const was = JSON.parse(before) as Manifest;
  const now = JSON.parse(after) as Manifest;
  const removed: string[] = [];
  let text = after;
  for (const section of ['dependencies', 'devDependencies'] as const) {
    const other = section === 'dependencies' ? 'devDependencies' : 'dependencies';
    for (const name of Object.keys(now[section] ?? {})) {
      const addedHere = was[section]?.[name] === undefined && was[other]?.[name] !== undefined;
      if (!addedHere || now[other]?.[name] === undefined) continue;
      const next = removeFromSection(text, section, name);
      if (next === null) return null;
      text = next;
      removed.push(name);
    }
  }
  if (removed.length === 0) return null;
  const expected = JSON.parse(after) as Manifest;
  for (const name of removed) {
    for (const section of ['dependencies', 'devDependencies'] as const) {
      if (was[section]?.[name] === undefined) delete expected[section]?.[name];
    }
  }
  return JSON.stringify(JSON.parse(text)) === JSON.stringify(expected) ? { text, removed } : null;
}

/** Drop one entry's line from a section, and the comma it leaves dangling when it was last. */
function removeFromSection(text: string, section: string, name: string): string | null {
  const escaped = name.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
  let changed = false;
  const next = text.replace(new RegExp(`"${section}"\\s*:\\s*\\{[^}]*\\}`), (block) => {
    const line = new RegExp(`\\n[ \\t]*"${escaped}"\\s*:\\s*"[^"]*"(,?)`);
    const out = block.replace(line, (_m, comma: string) => {
      changed = true;
      return comma === ',' ? '' : '\u0000';
    });
    // The entry was last: the one before it keeps no trailing comma.
    return out.replace(/,(\s*)\u0000/, '$1').replace('\u0000', '');
  });
  return changed ? next : null;
}
