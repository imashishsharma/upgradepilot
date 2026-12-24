/**
 * The two frameworks the JS upgrade moves, as the loop (loop.ts) sees them:
 * how a hop is planned, how the framework itself moves, and how the project
 * builds. Everything else — Node, libraries, tests, judging — is shared.
 */

import { execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import { newestAdmitting, planAngular, type Hop as AngularHop } from './angular.js';
import type { Problem } from './build-output.js';
import type { Framework, FrameworkHop, KnownJsFix } from './loop.js';
import type { JsProject } from './project.js';
import { installedVersion, removeAddedDuplicates, setDependencyVersion } from './project.js';
import { admits, releases, type Registry } from './registry.js';
import { ANGULAR_REPLACEMENTS } from './replacements.js';
import { entryCandidates, newestForReact, planReact, sourceDirs, type ReactHop } from './react.js';
import { toCreateRoot } from './react-root.js';

/** A request to the registry that never got an answer. */
const NETWORK_FAILURE = /\b(EHOSTUNREACH|ECONNRESET|ETIMEDOUT|EAI_AGAIN|ENETUNREACH|ECONNREFUSED|socket hang up)\b/;

export const ANGULAR: Framework<AngularHop> = {
  id: 'angular',
  title: 'Angular',
  core: '@angular/core',
  async plan(project, targetMajor, registry) {
    const planned = await planAngular(project, targetMajor, registry);
    return planned === null ? null : { from: planned.facts.core, hops: planned.hops };
  },
  async update(hop, ctx) {
    const path = join(ctx.dir, 'package.json');
    const declaredBefore = readFileSync(path, 'utf8');
    let result = await ctx.run([ctx.bin('ng'), 'update', ...hop.update, '--force', '--allow-dirty'], `ng-update-${hop.to}`);
    // A dropped connection to the registry is not the update failing: try again, from the same package.json.
    for (let retry = 1; retry <= 2 && result.exitCode !== 0 && NETWORK_FAILURE.test(result.log); retry += 1) {
      writeFileSync(join(ctx.dir, 'package.json'), declaredBefore);
      result = await ctx.run([ctx.bin('ng'), 'update', ...hop.update, '--force', '--allow-dirty'], `ng-update-${hop.to}-retry-${retry}`);
    }
    const what = `ng update ${hop.update.join(' ')}`;
    const reason = 'the Angular packages and their migrations';
    if (result.exitCode !== 0) return { ok: false, log: result.log, what, reason };
    let log = result.log;
    const done = [what];
    // A second, stale entry ng update added beside the one it moved decides what is installed.
    const duplicates = removeAddedDuplicates(declaredBefore, readFileSync(path, 'utf8'));
    if (duplicates !== null) {
      writeFileSync(path, duplicates.text);
      done.push(`drop the second ${duplicates.removed.join(', ')} entry it added in the other section`);
    }
    const lockstep = frameworkLockstep(readFileSync(path, 'utf8'), hop.landing);
    if (lockstep !== null) writeFileSync(path, lockstep.text);
    if (lockstep !== null || duplicates !== null) {
      const installed = await ctx.install(`lockstep-${hop.to}`);
      log += `\n${installed.log}`;
      if (!installed.ok) return { ok: false, log, what, reason };
      if (lockstep !== null) done.push(`${lockstep.moved.join(', ')} to ${hop.landing} with core`);
    }
    const peers = await frameworkPeers(ctx.dir, readFileSync(path, 'utf8'), ctx.registry);
    if (peers !== null) {
      writeFileSync(path, peers.text);
      const installed = await ctx.install(`peers-${hop.to}`);
      log += `\n${installed.log}`;
      if (!installed.ok) return { ok: false, log, what, reason };
      done.push(peers.moved.join(', '));
    }
    return { ok: true, log, what: done.join(', then '), reason };
  },
  async afterCompanions(hop, ctx) {
    // A Material line that lagged core skipped its own migrations: run them now.
    for (const companion of hop.companions.filter((c) => c.name === '@angular/material' || c.name === '@angular/cdk')) {
      await ctx.run(
        [ctx.bin('ng'), 'update', companion.name, '--migrate-only', `--from=${companion.from}`, `--to=${companion.to}`, '--allow-dirty'],
        `migrate-${companion.name.replace('/', '-')}`,
      );
    }
  },
  buildCommand: (_project, bin, outDir, buildArgs) => [bin('ng'), 'build', `--output-path=${outDir}`, ...buildArgs],
  newest: (packument, hop) => newestAdmitting(packument, hop.landing),
  fixPrompt: (hop, problems, failingTests, buildCommand) =>
    jsFixPrompt('Angular', hop, '`ng update` has already run, with its migrations, and is committed.', problems, failingTests, buildCommand),
  allowedBash: ['npx ng', 'npx tsc', './node_modules/.bin/ng', './node_modules/.bin/tsc'],
  knownFixes: (problems, dir) => materialRenames(problems, dir),
  replacements: ANGULAR_REPLACEMENTS,
};

/**
 * The framework packages that release in lockstep with @angular/core. ng
 * update can move them past core (asked for @angular/core@15, Angular CLI 15
 * wrote 16.2.12 for @angular/common and the rest, the version npm tags
 * v16-lts), which leaves a build that cannot start.
 */
const ANGULAR_LOCKSTEP = [
  'animations', 'common', 'compiler', 'compiler-cli', 'elements', 'forms', 'language-service', 'localize',
  'platform-browser', 'platform-browser-dynamic', 'platform-server', 'router', 'service-worker', 'upgrade',
].map((name) => `@angular/${name}`);

/** Set every lockstep package not on core's major to core's release; null when all are. */
export function frameworkLockstep(packageJson: string, landing: string): { text: string; moved: string[] } | null {
  const major = (range: string) => /(\d+)\./.exec(range)?.[1];
  const parsed = JSON.parse(packageJson) as Record<string, Record<string, string> | undefined>;
  const declared = { ...parsed.dependencies, ...parsed.devDependencies };
  const moved = ANGULAR_LOCKSTEP.filter((name) => declared[name] !== undefined && major(declared[name]!) !== major(landing));
  if (moved.length === 0) return null;
  let text = packageJson;
  for (const name of moved) text = setDependencyVersion(text, name, landing) ?? text;
  return { text, moved };
}

/** The installed packages whose peer ranges the framework's toolchain is held to. */
const ANGULAR_TOOLCHAIN = ['@angular/core', '@angular/compiler-cli', '@angular-devkit/build-angular'];

/**
 * Move a dependency the project declares (TypeScript, zone.js, rxjs) into the
 * peer ranges the toolchain it now has installed declares, when ng update left
 * it outside them (Angular CLI 15 wrote typescript 5.1.6 for a compiler that
 * asks for >=4.8.2 <5.0): the newest release every one of those ranges admits.
 * Null when every peer is satisfied, or no release satisfies them all.
 */
export async function frameworkPeers(dir: string, packageJson: string, registry: Registry): Promise<{ text: string; moved: string[] } | null> {
  const parsed = JSON.parse(packageJson) as Record<string, Record<string, string> | undefined>;
  const declared = { ...parsed.dependencies, ...parsed.devDependencies };
  const ranges = new Map<string, string[]>();
  for (const tool of ANGULAR_TOOLCHAIN) {
    const manifest = installedManifest(dir, tool);
    for (const [peer, range] of Object.entries(manifest?.peerDependencies ?? {})) {
      if (declared[peer] === undefined || peer.startsWith('@angular/')) continue;
      ranges.set(peer, [...(ranges.get(peer) ?? []), range]);
    }
  }
  let text = packageJson;
  const moved: string[] = [];
  for (const [peer, wanted] of ranges) {
    const current = installedVersion(dir, peer);
    if (current !== null && wanted.every((range) => admits(range, current))) continue;
    const packument = await registry(peer);
    const best = packument === null ? undefined : releases(packument).filter((release) => wanted.every((range) => admits(range, release.version))).at(-1);
    if (best === undefined) continue;
    const next = setDependencyVersion(text, peer, best.version);
    if (next === null) continue;
    text = next;
    moved.push(`${peer} ${current ?? declared[peer]} → ${best.version} (${[...new Set(wanted)].join(' and ')})`);
  }
  return moved.length === 0 ? null : { text, moved };
}

function installedManifest(dir: string, name: string): { peerDependencies?: Record<string, string> } | null {
  try {
    return JSON.parse(readFileSync(join(dir, 'node_modules', name, 'package.json'), 'utf8')) as { peerDependencies?: Record<string, string> };
  } catch {
    return null;
  }
}

/** `yarn run build` and the like: a React project builds the way its own scripts say. */
function scriptCommand(project: JsProject, script: string): string[] {
  switch (project.packageManager) {
    case 'yarn':
    case 'yarn-berry':
      return ['yarn', 'run', script];
    case 'pnpm':
      return ['pnpm', 'run', script];
    case 'npm':
      return ['npm', 'run', script];
  }
}

export const REACT: Framework<ReactHop> = {
  id: 'react',
  title: 'React',
  core: 'react',
  // Create React App's build fails on lint warnings when CI is set; the project's own build decides.
  env: { CI: 'false' },
  async plan(project, targetMajor, registry) {
    const planned = await planReact(project, targetMajor, registry);
    return planned === null ? null : { from: planned.facts.react, hops: planned.hops };
  },
  async update(hop, ctx) {
    const path = join(ctx.dir, 'package.json');
    let text = readFileSync(path, 'utf8');
    for (const entry of hop.set) text = setDependencyVersion(text, entry.name, entry.to) ?? text;
    writeFileSync(path, text);
    const installed = await ctx.install(`react-${hop.to}`);
    const what = `${hop.set.map((entry) => `${entry.name} ${entry.to}`).join(', ')}${hop.codemods.length > 0 ? `; ${hop.codemods.map((codemod) => codemod.what.split(' (')[0]).join(', ')}` : ''}`;
    if (!installed.ok) return { ok: false, log: installed.log, what, reason: 'the install failed' };

    const notes: string[] = [];
    for (const codemod of hop.codemods) {
      const result = await ctx.run(codemod.command, `codemod-${hop.to}-${codemod.command[2]?.replace(/[@/]/g, '-') ?? 'x'}`);
      if (result.exitCode !== 0) notes.push(`${codemod.what.split(' (')[0]} did not finish (see its log)`);
    }
    if (hop.rootApi) {
      const files = execFileSync('git', ['ls-files', '--', ...sourceDirs(ctx.dir)], { cwd: ctx.dir, encoding: 'utf8' }).split('\n').filter(Boolean);
      let rewritten = 0;
      for (const file of entryCandidates(ctx.dir, files)) {
        const next = toCreateRoot(readFileSync(join(ctx.dir, file), 'utf8'), file);
        if (next !== null) {
          writeFileSync(join(ctx.dir, file), next);
          rewritten += 1;
        }
      }
      if (rewritten > 0) notes.push(`ReactDOM.render → createRoot in ${rewritten} file(s)`);
    }
    return { ok: true, log: installed.log, what, reason: ['React and its own packages on the new major', ...notes].join('; ') };
  },
  buildCommand: (project, bin, _outDir, buildArgs) =>
    project.scripts['build'] !== undefined ? [...scriptCommand(project, 'build'), ...buildArgs] : [bin('vite'), 'build', ...buildArgs],
  newest: (packument, hop) => newestForReact(packument, hop.landing),
  fixPrompt: (hop, problems, failingTests, buildCommand) =>
    jsFixPrompt('React', hop, 'react and react-dom have been moved, and the React codemods have run; that is committed.', problems, failingTests, buildCommand),
  allowedBash: ['npx tsc', './node_modules/.bin/tsc', 'npm run build', 'yarn build', 'yarn run build', 'pnpm run build'],
};

/** The AI fixer's brief; `done` says what has already run and is committed. */
export function jsFixPrompt(title: string, hop: FrameworkHop, done: string, problems: Problem[], failingTests: string[], buildCommand: string): string {
  const evidence = problems
    .slice(0, 25)
    .map((problem) => `- ${problem.file ? `${problem.file}${problem.line ? `:${problem.line}` : ''}` : '(no file)'}: ${problem.code ? `${problem.code} ` : ''}${problem.message}`)
    .join('\n');
  const tests = failingTests.slice(0, 15).map((id) => `- ${id}`).join('\n');
  return `You are finishing a ${title} ${hop.from} → ${hop.to} upgrade of this project.
${done} Third-party libraries have been moved to releases that support ${title} ${hop.to}.
Fix the failures below, and only those.

${evidence ? `## Build errors\n${evidence}\n` : ''}${tests ? `## Tests that passed before the upgrade and fail now\n${tests}\n` : ''}
## Rules (a change that breaks one is rejected automatically)
- Do not delete, skip (xit, xdescribe, .skip) or weaken tests, and do not change what a test asserts.
- Do not edit node_modules, dist, build or other generated output.
- Do not change package.json or the lockfile; library versions are chosen outside this step.
- Make the smallest change that keeps the behaviour the application had before the upgrade.
- Do not run git. Do not install anything.
- If the right fix changes behaviour (a route, a form's validation, what a user may see or do), do not make it:
  say so in your summary and stop.

The build that will judge your change is:
  ${buildCommand}

End with a short summary: what you changed, in which files, and why. If you made no change, say why.`;
}

/**
 * Template APIs Angular Material removed, and what replaces each one exactly
 * (Material's changelog). Applied only when the build names the old one.
 */
export const MATERIAL_RENAMES: Array<[string, string]> = [
  ['matTextareaAutosize', 'cdkTextareaAutosize'],
  ['matAutosizeMinRows', 'cdkAutosizeMinRows'],
  ['matAutosizeMaxRows', 'cdkAutosizeMaxRows'],
];

function sourceFiles(dir: string): string[] {
  try {
    return execFileSync('git', ['ls-files', '--', 'src', 'projects'], { cwd: dir, encoding: 'utf8' })
      .split('\n')
      .filter((file) => /\.(html|ts)$/.test(file));
  } catch {
    return [];
  }
}

export function materialRenames(problems: Problem[], dir: string): KnownJsFix[] {
  const named = MATERIAL_RENAMES.filter(([from]) => problems.some((problem) => problem.message.includes(`'${from}'`)));
  if (named.length === 0) return [];
  return [
    {
      key: `material-renames:${named.map(([from]) => from).join(',')}`,
      what: `rename removed Angular Material template APIs (${named.map(([from, to]) => `${from} → ${to}`).join(', ')})`,
      apply: () => {
        let changed = false;
        for (const file of sourceFiles(dir)) {
          const path = join(dir, file);
          const text = readFileSync(path, 'utf8');
          // Every rename at once: a template using one alias usually uses its min/max rows too.
          let next = text;
          for (const [from, to] of MATERIAL_RENAMES) next = next.replace(new RegExp(`\\b${from}\\b`, 'g'), to);
          if (next !== text) {
            writeFileSync(path, next);
            changed = true;
          }
        }
        return changed;
      },
    },
  ];
}
