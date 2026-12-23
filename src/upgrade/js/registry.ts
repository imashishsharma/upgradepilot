/**
 * The npm registry, read for facts the upgrade needs: which releases of a
 * package exist, and what each declares (peer ranges, engines, deprecation).
 * The abbreviated document is enough and is a fraction of the full one.
 */

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import semver from 'semver';

export interface Release {
  version: string;
  peerDependencies?: Record<string, string>;
  engines?: Record<string, string>;
  deprecated?: string;
}

export interface Packument {
  name: string;
  versions: Record<string, Release>;
  'dist-tags'?: Record<string, string>;
}

/** Resolves to null when the registry has no such package (or refuses to say). */
export type Registry = (name: string) => Promise<Packument | null>;

export type Fetch = (url: string, init: { headers: Record<string, string> }) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export const DEFAULT_REGISTRY = 'https://registry.npmjs.org';

/** The registry the project installs from: npm_config_registry, then .npmrc, then .yarnrc(.yml). */
export function projectRegistry(dir: string, env: NodeJS.ProcessEnv = process.env): string {
  const fromEnv = env['npm_config_registry'] ?? env['NPM_CONFIG_REGISTRY'];
  if (fromEnv) return fromEnv.replace(/\/$/, '');
  const read = (file: string, pattern: RegExp) => {
    const path = join(dir, file);
    if (!existsSync(path)) return null;
    return pattern.exec(readFileSync(path, 'utf8'))?.[1] ?? null;
  };
  const found =
    read('.npmrc', /^\s*registry\s*=\s*(\S+)/m) ??
    read('.yarnrc.yml', /^\s*npmRegistryServer\s*:\s*["']?([^"'\s]+)/m) ??
    read('.yarnrc', /^\s*registry\s+["']?([^"'\s]+)/m);
  return (found ?? DEFAULT_REGISTRY).replace(/\/$/, '');
}

export function npmRegistry(base: string = DEFAULT_REGISTRY, fetcher: Fetch = fetch as unknown as Fetch): Registry {
  const cache = new Map<string, Promise<Packument | null>>();
  return (name) => {
    let pending = cache.get(name);
    if (pending === undefined) {
      const url = `${base}/${name.startsWith('@') ? `@${encodeURIComponent(name.slice(1))}` : encodeURIComponent(name)}`;
      pending = fetcher(url, { headers: { accept: 'application/vnd.npm.install-v1+json' } })
        .then(async (response) => (response.ok ? ((await response.json()) as Packument) : null))
        .catch(() => null);
      cache.set(name, pending);
    }
    return pending;
  };
}

/** Released (not pre-release, not deprecated) versions, oldest first. */
export function releases(packument: Packument): Release[] {
  return Object.values(packument.versions)
    .filter((release) => semver.valid(release.version) !== null && semver.prerelease(release.version) === null && !release.deprecated)
    .sort((a, b) => semver.compare(a.version, b.version));
}

/** The newest release in one major line, or null. */
export function latestInMajor(packument: Packument, major: number): Release | null {
  return releases(packument).filter((release) => semver.major(release.version) === major).at(-1) ?? null;
}

/** True when `version` satisfies `range`; a malformed range satisfies nothing. */
export function admits(range: string, version: string): boolean {
  try {
    return semver.satisfies(version, range, { includePrerelease: false });
  } catch {
    return false;
  }
}
