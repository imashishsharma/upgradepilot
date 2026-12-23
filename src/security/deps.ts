/**
 * The exact dependency versions a project builds with, for vulnerability
 * lookup: what is resolved, not what a range allows.
 *
 * Java: the jars of the resolved classpath, whose paths in the Gradle or Maven
 * cache carry group, artifact and version. npm: the lockfile. A project whose
 * versions cannot be read exactly is reported as such, never approximated
 * from a version range.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

export type Ecosystem = 'Maven' | 'npm';

export interface Dependency {
  ecosystem: Ecosystem;
  /** Maven: group:artifact. npm: the package name. */
  name: string;
  version: string;
  /** Where the version was read. */
  source: string;
  /** Declared directly in the build file, so a fix is an edit there. */
  direct: boolean;
  /** Only used to build or test (npm devDependency trees): it never runs in production. */
  developmentOnly?: boolean;
}

/** group:artifact:version from a jar path in the Gradle or Maven cache, or null. */
export function coordinatesOfJar(path: string): { name: string; version: string } | null {
  const parts = path.split(/[\\/]/);
  const gradle = parts.indexOf('files-2.1');
  if (gradle >= 0 && parts.length > gradle + 3) {
    return { name: `${parts[gradle + 1]}:${parts[gradle + 2]}`, version: parts[gradle + 3]! };
  }
  const m2 = parts.indexOf('repository');
  if (m2 >= 0 && parts.length >= m2 + 4) {
    // .../repository/<group path...>/<artifact>/<version>/<artifact>-<version>.jar
    const version = parts[parts.length - 2]!;
    const artifact = parts[parts.length - 3]!;
    const group = parts.slice(m2 + 1, parts.length - 3).join('.');
    if (group && artifact && version && parts[parts.length - 1]!.startsWith(`${artifact}-${version}`)) {
      return { name: `${group}:${artifact}`, version };
    }
  }
  return null;
}

/** Maven dependencies from a classpath file (one jar per line), marked direct when the build file names them. */
export function mavenDependencies(repoPath: string, classpathFile: string, buildFiles: string[]): Dependency[] {
  const declared = buildFiles.map((file) => readText(join(repoPath, file)) ?? '').join('\n');
  const seen = new Map<string, Dependency>();
  for (const jar of (readText(classpathFile) ?? '').split(/\r?\n/)) {
    const coordinates = jar.trim() ? coordinatesOfJar(jar.trim()) : null;
    if (coordinates === null) continue;
    const [group, artifact] = coordinates.name.split(':') as [string, string];
    const key = `${coordinates.name}@${coordinates.version}`;
    if (seen.has(key)) continue;
    seen.set(key, {
      ecosystem: 'Maven',
      name: coordinates.name,
      version: coordinates.version,
      source: 'resolved classpath',
      direct: declared.includes(`${group}:${artifact}`) || new RegExp(`<artifactId>${escape(artifact)}</artifactId>`).test(declared),
    });
  }
  return [...seen.values()];
}

/** npm dependencies from package-lock.json (v1–v3) or yarn.lock (v1), with the manifest's direct ones marked. */
export function npmDependencies(repoPath: string, dir = '.'): Dependency[] {
  const root = join(repoPath, dir);
  const manifest = safeJson(join(root, 'package.json')) as { dependencies?: Record<string, string>; devDependencies?: Record<string, string> } | null;
  const direct = new Set(Object.keys({ ...manifest?.dependencies, ...manifest?.devDependencies }));
  const out = new Map<string, Dependency>();
  const add = (name: string, version: string, source: string, dev = false) => {
    if (!name || !/^\d/.test(version)) return;
    out.set(`${name}@${version}`, { ecosystem: 'npm', name, version, source, direct: direct.has(name), ...(dev ? { developmentOnly: true } : {}) });
  };

  const lock = safeJson(join(root, 'package-lock.json')) as
    | { packages?: Record<string, { version?: string; dev?: boolean }>; dependencies?: Record<string, { version?: string; dev?: boolean; dependencies?: unknown }> }
    | null;
  if (lock?.packages) {
    for (const [path, entry] of Object.entries(lock.packages)) {
      if (!path || !entry.version) continue;
      add(path.slice(path.lastIndexOf('node_modules/') + 'node_modules/'.length), entry.version, `${dir}/package-lock.json`.replace(/^\.\//, ''), entry.dev === true);
    }
    return [...out.values()];
  }
  if (lock?.dependencies) {
    const walk = (deps: Record<string, { version?: string; dev?: boolean; dependencies?: unknown }>) => {
      for (const [name, entry] of Object.entries(deps)) {
        if (entry.version) add(name, entry.version, `${dir}/package-lock.json`.replace(/^\.\//, ''), entry.dev === true);
        if (entry.dependencies && typeof entry.dependencies === 'object') walk(entry.dependencies as typeof deps);
      }
    };
    walk(lock.dependencies);
    return [...out.values()];
  }

  const yarn = readText(join(root, 'yarn.lock'));
  if (yarn !== null) {
    // v1: `"name@range", name@range2:\n  version "1.2.3"`. Berry: `"name@npm:range":\n  version: 1.2.3`.
    const blocks = yarn.split(/\n(?=\S)/);
    for (const block of blocks) {
      const header = block.split('\n')[0] ?? '';
      if (header.startsWith('#') || !header.includes('@')) continue;
      const first = header.replace(/:$/, '').split(',')[0]!.trim().replace(/^"|"$/g, '');
      const name = first.startsWith('@') ? `@${first.slice(1).split('@')[0]}` : first.split('@')[0]!;
      const version = /\n\s+version:?\s+"?([^"\n]+)"?/.exec(block)?.[1];
      if (name && version) add(name, version.trim(), `${dir}/yarn.lock`.replace(/^\.\//, ''));
    }
  }
  return [...out.values()];
}

function escape(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function readText(path: string): string | null {
  try {
    return readFileSync(path, 'utf8');
  } catch {
    return null;
  }
}

function safeJson(path: string): unknown {
  if (!existsSync(path)) return null;
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

