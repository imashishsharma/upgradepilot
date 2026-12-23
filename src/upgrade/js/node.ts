/**
 * Node.js runtimes on this machine. Each framework major declares the Node
 * versions it runs on (its `engines.node`); a hop runs on one that both the
 * old and the new release accept, when there is one.
 */

import { execFileSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, join } from 'node:path';

import semver from 'semver';

import { admits } from './registry.js';

export interface NodeRuntime {
  version: string;
  /** The directory holding `node`, `npm` and `npx`. */
  bin: string;
}

function versionAt(bin: string): string | null {
  try {
    return semver.clean(execFileSync(join(bin, 'node'), ['--version'], { encoding: 'utf8', timeout: 10000 }).trim());
  } catch {
    return null;
  }
}

/** nvm, volta, fnm, Homebrew's node@N, and whatever `node` is on PATH. */
export function discoverNodeRuntimes(env: NodeJS.ProcessEnv = process.env, home = homedir()): NodeRuntime[] {
  const found = new Map<string, NodeRuntime>();
  const add = (bin: string, version: string | null) => {
    const clean = version === null ? null : semver.clean(version);
    if (clean !== null && existsSync(join(bin, 'node')) && !found.has(clean)) found.set(clean, { version: clean, bin });
  };
  const children = (dir: string) => (existsSync(dir) ? readdirSync(dir) : []);

  const nvm = join(env['NVM_DIR'] ?? join(home, '.nvm'), 'versions', 'node');
  for (const name of children(nvm)) add(join(nvm, name, 'bin'), name);
  const volta = join(env['VOLTA_HOME'] ?? join(home, '.volta'), 'tools', 'image', 'node');
  for (const name of children(volta)) add(join(volta, name, 'bin'), name);
  const fnm = join(env['FNM_DIR'] ?? join(home, '.fnm'), 'node-versions');
  for (const name of children(fnm)) add(join(fnm, name, 'installation', 'bin'), name);
  for (const prefix of ['/opt/homebrew/opt', '/usr/local/opt']) {
    for (const name of children(prefix).filter((entry) => /^node(@\d+)?$/.test(entry))) {
      const bin = join(prefix, name, 'bin');
      if (existsSync(join(bin, 'node'))) add(bin, versionAt(bin));
    }
  }
  for (const dir of (env['PATH'] ?? '').split(delimiter)) {
    if (dir && existsSync(join(dir, 'node'))) add(dir, versionAt(dir));
  }
  return [...found.values()].sort((a, b) => semver.compare(a.version, b.version));
}

/**
 * The runtime for a step: the oldest that satisfies every range in
 * `required`; failing that, the oldest that satisfies `required[0]` (the
 * release being moved to). Oldest, because a newer Node is the likelier to
 * break an old toolchain.
 */
export function chooseNode(runtimes: NodeRuntime[], required: string[]): NodeRuntime | null {
  const all = runtimes.find((runtime) => required.every((range) => admits(range, runtime.version)));
  if (all !== undefined) return all;
  const first = required[0];
  return first === undefined ? null : (runtimes.find((runtime) => admits(first, runtime.version)) ?? null);
}

/** An environment whose `node`, `npm`, `npx` and `yarn` resolve to this runtime first. */
export function envFor(runtime: NodeRuntime, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  return { ...env, PATH: `${runtime.bin}${delimiter}${env['PATH'] ?? ''}` };
}
