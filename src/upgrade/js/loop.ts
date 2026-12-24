/**
 * The JS upgrade run — ADR-0050 (Angular), ADR-0051 (React). One major at a
 * time, on a branch:
 *
 *   baseline → for each hop: the framework's own move (ng update; or React's
 *   versions and codemods) → the libraries that support it → build and test
 *   → known fixes, then (opt-in) the AI fixer → keep only what made things
 *   better → next hop, or stop.
 *
 * Every hop ends either green — the build passes and every test that passed
 * at baseline passes — or with what is left handed back, cited. When the
 * project's tests do not run at baseline, the report says so: then only the
 * build vouches for a hop. What differs per framework is a `Framework`
 * (frameworks.ts); everything here is shared.
 */

import { execFileSync } from 'node:child_process';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import semver from 'semver';

import type { Fixer } from '../fixer.js';
import { guardrailViolations } from '../fixer.js';
import { branchExists, commitChanges, currentBranch, git, gitDir, head, isGitRepo, resetTo, trackedChanges, untracked } from '../git.js';
import { atParity, diffTests, type TestResult } from '../test-reports.js';
import { ANGULAR } from './frameworks.js';
import { attributeToLibraries, parseBuildOutput, type Problem } from './build-output.js';
import { envFor, type NodeRuntime } from './node.js';
import { admits, type Release } from './registry.js';
import { installCommand, installedVersion, JsUpgradeError, peerHolders, readJsProject, replaceDependency, setDependencyVersion, type JsProject } from './project.js';
import { rewriteSpecifiers, type Replacement } from './replacements.js';
import type { Packument, Registry } from './registry.js';
import type { CommandResult, Runner } from './run.js';
import { readTestResults, testCommand, testRunnerOf, type TestRunnerKind } from './tests.js';

export { JsUpgradeError };

export interface JsUpgradeOptions {
  /** The git repository. */
  repoPath: string;
  /** The directory holding package.json (the repository, or a folder in it). */
  dir: string;
  targetMajor: number;
  registry: Registry;
  runtimes: NodeRuntime[];
  runner: (logDir: string) => Runner;
  fixer: Fixer | null;
  maxBuilds: number;
  maxMinutes: number;
  /** AI attempts per hop. */
  attempts: number;
  buildArgs: string[];
  /** The Node the developer runs (on PATH): preferred whenever it satisfies every range. */
  preferNode?: string | undefined;
  branch?: string | undefined;
  log?: (message: string) => void;
  now?: () => number;
}

/** What every framework's hop carries; a framework adds what its own move needs. */
export interface FrameworkHop {
  from: number;
  to: number;
  /** The framework release the hop lands on. */
  landing: string;
  /** Node ranges: the new release's, and the one moved from. */
  node: { target: string; current: string | null };
  companions: Array<{ name: string; from: string; to: string; alsoNeeds: string[] }>;
  held: Array<{ name: string; version: string; peer: string }>;
  /** Held libraries swapped for a maintained drop-in fork in this hop. */
  replacements?: Array<{ from: string; fromVersion: string; to: string; toVersion: string; source: string }>;
}

export interface HopContext {
  dir: string;
  env: NodeJS.ProcessEnv;
  bin: (name: string) => string;
  run: (command: string[], label: string) => Promise<CommandResult>;
  install: (label: string) => Promise<{ ok: boolean; log: string }>;
  registry: Registry;
}

export interface Framework<H extends FrameworkHop = FrameworkHop> {
  id: 'angular' | 'react';
  title: string;
  /** The package whose installed version says which major the project is on. */
  core: string;
  plan(project: JsProject, targetMajor: number, registry: Registry): Promise<{ from: string; hops: H[] } | null>;
  /** The framework's own move for a hop. `log` is read for Node engine refusals. */
  update(hop: H, ctx: HopContext): Promise<{ ok: boolean; log: string; what: string; reason: string }>;
  /** After the companions are installed (Angular: Material's skipped migrations). */
  afterCompanions?(hop: H, ctx: HopContext): Promise<void>;
  buildCommand(project: JsProject, bin: (name: string) => string, outDir: string, buildArgs: string[]): string[];
  newest(packument: Packument, hop: H): Release | null;
  fixPrompt(hop: H, problems: Problem[], failingTests: string[], buildCommand: string): string;
  /** Bash commands the AI fixer may run to check its work. */
  allowedBash: string[];
  /** Environment every command of this framework runs with. */
  env?: Record<string, string>;
  /** Maintained drop-in forks of libraries their maintainers stopped (replacements.ts). */
  replacements?: Replacement[];
  /** Exact repairs this framework knows for errors its own upgrades cause (renamed template APIs and the like). */
  knownFixes?(problems: Problem[], dir: string): KnownJsFix[];
}

export interface KnownJsFix {
  /** Tried once per hop. */
  key: string;
  what: string;
  /** Edits the working tree; false when nothing was there to change. */
  apply(): boolean;
}

interface State {
  label: string;
  built: boolean;
  problems: Problem[];
  tests: Map<string, TestResult>;
  logPath: string;
}

export interface Step {
  what: string;
  kept: boolean;
  reason: string;
  sha: string | null;
  /** Written by a model: its own account of the change. */
  aiSummary?: string;
}

export interface HopReport {
  from: number;
  to: number;
  landing: string;
  status: 'green' | 'stuck' | 'not-started';
  node: string | null;
  companions: FrameworkHop['companions'];
  held: FrameworkHop['held'];
  replacements: NonNullable<FrameworkHop['replacements']>;
  steps: Step[];
  /** What still fails at the end of the hop. */
  problems: Problem[];
  regressed: string[];
  notes: string[];
}

export interface JsUpgradeReport {
  framework: 'angular' | 'react';
  title: string;
  from: string;
  to: number;
  status: 'upgraded' | 'stuck' | 'baseline-broken' | 'nothing-to-do';
  branch: string;
  startBranch: string;
  startSha: string;
  logDir: string;
  testRunner: TestRunnerKind | null;
  baseline: { built: boolean; tests: number; passed: number } | null;
  hops: HopReport[];
  builds: number;
  minutes: number;
  costUsd: number;
  notes: string[];
}

export const JS_REPORT_MD = 'upgrade-report.md';

export function runAngularUpgrade(options: JsUpgradeOptions): Promise<JsUpgradeReport> {
  return runJsUpgrade(ANGULAR, options);
}

export async function runJsUpgrade<H extends FrameworkHop>(framework: Framework<H>, options: JsUpgradeOptions): Promise<JsUpgradeReport> {
  const title = framework.title;
  const now = options.now ?? Date.now;
  const started = now();
  const log = options.log ?? (() => {});
  const { repoPath, dir } = options;
  if (!isGitRepo(repoPath)) throw new JsUpgradeError(`${repoPath} is not a git repository; the upgrade works on a branch of it.`);
  const dirty = trackedChanges(repoPath);
  if (dirty.length > 0) throw new JsUpgradeError(`the work tree has uncommitted changes (${dirty.slice(0, 5).join(', ')}); commit or stash them first.`);
  const project = readJsProject(dir);
  if (project === null) throw new JsUpgradeError(`no package.json in ${dir}.`);
  // The plan starts from what is installed; node_modules left from another branch would start it from the wrong major.
  const declared = project.dependencies.find((dependency) => dependency.name === framework.core)?.range;
  const installedCore = installedVersion(dir, framework.core);
  if (declared !== undefined && installedCore !== null && semver.validRange(declared) !== null && !semver.satisfies(installedCore, declared)) {
    throw new JsUpgradeError(
      `node_modules does not match package.json: ${framework.core} ${installedCore} is installed, package.json asks for ${declared}. Install the dependencies (${installCommand(project.packageManager).join(' ')}) and run again.`,
    );
  }
  const planned = await framework.plan(project, options.targetMajor, options.registry);
  if (planned === null) throw new JsUpgradeError(`${framework.core} is not installed in ${dir}/node_modules; install the project's dependencies first.`);
  if (planned.hops.length === 0) throw new JsUpgradeError(`the project is already on ${title} ${planned.from}.`);

  const preexisting = untracked(repoPath);
  const startBranch = currentBranch(repoPath);
  const startSha = head(repoPath);
  const branch = options.branch ?? `upgradepilot/upgrade-${framework.id}-${options.targetMajor}`;
  if (branchExists(repoPath, branch)) throw new JsUpgradeError(`branch ${branch} already exists; delete it or pass --branch.`);
  const logDir = join(gitDir(repoPath), 'upgradepilot-upgrade', new Date(started).toISOString().replace(/[:.]/g, '-'));
  mkdirSync(logDir, { recursive: true });
  git(repoPath, ['switch', '-q', '-c', branch]);
  log(`upgrade: ${title} ${planned.from} → ${options.targetMajor} in ${planned.hops.length} hop(s), on branch ${branch} (from ${startBranch} ${startSha.slice(0, 10)})`);
  log(`upgrade: logs in ${logDir}`);

  const run = options.runner(logDir);
  const testRunner = testRunnerOf(project);
  const report: JsUpgradeReport = {
    framework: framework.id,
    title,
    from: planned.from,
    to: options.targetMajor,
    status: 'stuck',
    branch,
    startBranch,
    startSha,
    logDir,
    testRunner,
    baseline: null,
    hops: planned.hops.map((hop) => ({
      from: hop.from,
      to: hop.to,
      landing: hop.landing,
      status: 'not-started',
      node: null,
      companions: hop.companions,
      held: hop.held,
      replacements: hop.replacements ?? [],
      steps: [],
      problems: [],
      regressed: [],
      notes: [],
    })),
    builds: 0,
    minutes: 0,
    costUsd: 0,
    notes: [],
  };
  const bin = (name: string) => join(dir, 'node_modules', '.bin', name);
  const envOn = (runtime: NodeRuntime): NodeJS.ProcessEnv => ({ ...envFor(runtime), ...framework.env });
  /** Runtimes in the order to try them: the developer's own Node first, then oldest to newest. */
  const runtimes = [...options.runtimes].sort((a, b) => Number(b.version === options.preferNode) - Number(a.version === options.preferNode));
  const overBudget = () => report.builds >= options.maxBuilds || (now() - started) / 60000 >= options.maxMinutes;
  let n = 0;
  /** Node ranges dependencies declared when an install refused this Node. */
  const nodeNeeds: string[] = [];
  // Packages a release move was held back for by another package's peer range, with why.
  const heldBack = new Map<string, string>();

  const check = async (label: string, env: NodeJS.ProcessEnv, current: JsProject): Promise<State> => {
    n += 1;
    report.builds += 1;
    const build = await run(framework.buildCommand(current, bin, join(logDir, 'dist'), options.buildArgs), `${n}-${label}-build`, env);
    const problems = attributeToLibraries(parseBuildOutput(build.log), (file) => {
      try {
        return readFileSync(join(dir, file), 'utf8');
      } catch {
        return null;
      }
    });
    if (build.exitCode !== 0 && problems.length === 0) {
      problems.push({ file: null, line: null, code: null, message: build.timedOut ? 'the build timed out' : `the build exited with status ${build.exitCode}; see ${relative(repoPath, build.logPath)}`, package: null });
    }
    const built = problems.length === 0;
    let tests = new Map<string, TestResult>();
    if (built && testRunner !== null) {
      const out = join(logDir, `${n}-${label}-tests.json`);
      const command = testCommand(current, testRunner, out, logDir);
      if (command !== null) {
        await run(command, `${n}-${label}-tests`, env);
        tests = readTestResults(testRunner, out, dir);
      }
    }
    return { label, built, problems, tests, logPath: build.logPath };
  };

  // Baseline, on a Node the current release runs on.
  const first = planned.hops[0]!;
  const baselineNode = runtimes.find((runtime) => admits(first.node.current ?? '*', runtime.version)) ?? null;
  if (baselineNode === null) {
    report.notes.push(`No Node.js on this machine satisfies ${title} ${planned.from}'s ${first.node.current}. Install one (nvm install) and run again.`);
    return finish('baseline-broken');
  }
  const baseline = await check('baseline', envOn(baselineNode), project);
  const passed = [...baseline.tests.values()].filter((test) => test.outcome === 'passed').length;
  report.baseline = { built: baseline.built, tests: baseline.tests.size, passed };
  if (!baseline.built) {
    report.notes.push(`The project does not build before the upgrade (${relative(repoPath, baseline.logPath)}): ${baseline.problems[0]?.message ?? ''}. Nothing was changed.`);
    return finish('baseline-broken');
  }
  log(`upgrade: baseline builds on Node ${baselineNode.version}; ${testRunner === null ? 'no test runner' : `${passed} of ${baseline.tests.size} test(s) pass (${testRunner})`}`);
  if (testRunner !== null && baseline.tests.size === 0) {
    report.notes.push(`The ${testRunner} tests did not run at baseline (no results were written), so only the build vouches for each hop. Fixing the test setup first makes this upgrade much safer.`);
  } else if (testRunner === null) {
    report.notes.push('The project has no test runner upgradepilot recognises (Karma, Jest, Vitest), so only the build vouches for each hop.');
  }

  for (const [index, hop] of planned.hops.entries()) {
    const hopReport = report.hops[index]!;
    if (overBudget()) {
      report.notes.push(`The build or time budget ran out before ${title} ${hop.to}.`);
      break;
    }
    // 1. The framework's own move, on a Node that the framework and every dependency accept.
    // A dependency's own engines range is learned from the install that refuses it.
    const beforeUpdate = head(repoPath);
    let node: NodeRuntime | null = null;
    let update: { ok: boolean; log: string; what: string; reason: string } | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      node = pickNode(hop);
      if (node === null) break;
      update = await framework.update(hop, context(envOn(node)));
      if (update.ok) break;
      const learned = engineRequirements(update.log).filter((range) => !admits(range, node!.version) && !nodeNeeds.includes(range));
      if (learned.length === 0) break;
      nodeNeeds.push(...learned);
      resetTo(repoPath, beforeUpdate, preexisting);
      // A failed install can leave node_modules half-replaced: put back what the lockfile says.
      await install(envOn(pickNode(hop) ?? node!), `restore-${hop.to}`);
      log(`upgrade: a dependency needs Node ${learned.join(' and ')}; trying again on another Node`);
    }
    if (node === null) {
      hopReport.status = 'stuck';
      hopReport.notes.push(
        `${title} ${hop.to} needs Node ${[hop.node.target, ...nodeNeeds].join(' and ')}; none installed satisfies that. Install one (nvm install) and run again from this branch.`,
      );
      break;
    }
    hopReport.node = node.version;
    const env = envOn(node);
    const ctx = context(env);
    log(`upgrade: ${title} ${hop.from} → ${hop.to} (${hop.landing}) on Node ${node.version}`);
    if (!update!.ok) {
      resetTo(repoPath, beforeUpdate, preexisting);
      await install(env, `restore-${hop.to}`);
      hopReport.status = 'stuck';
      hopReport.steps.push({ what: update!.what, kept: false, reason: `it failed: ${lastError(update!.log)}`, sha: null });
      hopReport.problems = parseBuildOutput(update!.log);
      break;
    }
    const updateSha = commitChanges(repoPath, `upgrade: ${title} ${hop.from} → ${hop.to} (${update!.what})`, preexisting);
    if (updateSha === null) {
      hopReport.status = 'stuck';
      hopReport.steps.push({ what: update!.what, kept: false, reason: 'it changed nothing', sha: null });
      break;
    }
    hopReport.steps.push({ what: update!.what, kept: true, reason: update!.reason, sha: updateSha });

    // 2. Third-party libraries that support the new release, and maintained forks for dead ones.
    const swaps = hop.replacements ?? [];
    if (hop.companions.length > 0 || swaps.length > 0) {
      const path = join(dir, 'package.json');
      let text = readFileSync(path, 'utf8');
      for (const companion of hop.companions) text = setDependencyVersion(text, companion.name, companion.to) ?? text;
      for (const swap of swaps) text = replaceDependency(text, swap.from, swap.to, swap.toVersion) ?? text;
      writeFileSync(path, text);
      for (const swap of swaps) rewriteProject(dir, swap.from, swap.to);
      const installed = await install(env, `companions-${hop.to}`);
      await framework.afterCompanions?.(hop, ctx);
      const moved = [...hop.companions.map((c) => `${c.name} ${c.to}`), ...swaps.map((s) => `${s.from} → ${s.to} ${s.toVersion}`)];
      const sha = commitChanges(repoPath, `upgrade: libraries that support ${title} ${hop.to} (${moved.join(', ')})`, preexisting);
      const count = hop.companions.length + swaps.length;
      hopReport.steps.push({
        what: `move ${count} librar${count === 1 ? 'y' : 'ies'} to releases that support ${title} ${hop.to}${swaps.length > 0 ? `, ${swaps.length} replaced by a maintained fork` : ''}`,
        kept: sha !== null,
        reason: installed.ok ? 'their peer ranges admit the new release' : 'installed with warnings',
        sha,
      });
    }

    // 3. Build, test, and fix until green or out of moves.
    const project = readJsProject(dir)!;
    let state = await check(`${framework.id}-${hop.to}`, env, project);
    let aiAttempts = 0;
    const tried = new Set<string>();
    while (!green(state) && !overBudget()) {
      const move = await nextMove(state, hop, project, tried, aiAttempts < options.attempts ? options.fixer : null);
      if (move === null) break;
      tried.add(move.key);
      const before = head(repoPath);
      const outcome = await move.apply(env);
      if (move.kind === 'ai') aiAttempts += 1;
      const violations = move.kind === 'ai' ? guardrailViolations(git(repoPath, ['diff', 'HEAD'])) : [];
      const next = await check(`${framework.id}-${hop.to}-fix`, env, readJsProject(dir)!);
      const reason = violations.length > 0 ? `breaks a rule: ${violations[0]!.file} ${violations[0]!.reason}` : judge(state, next);
      if (reason === null) {
        const sha = commitChanges(repoPath, `upgrade: ${move.what}`, preexisting);
        hopReport.steps.push({ what: move.what, kept: true, reason: next.built ? 'the build passes' : `${state.problems.length - next.problems.length} fewer error(s)`, sha, ...(outcome.summary ? { aiSummary: outcome.summary } : {}) });
        state = next;
      } else {
        resetTo(repoPath, before, preexisting);
        if (move.reinstall) await install(env, `revert-${n}`);
        hopReport.steps.push({ what: move.what, kept: false, reason, sha: null, ...(outcome.summary ? { aiSummary: outcome.summary } : {}) });
      }
      report.costUsd += outcome.costUsd ?? 0;
    }
    hopReport.problems = state.problems;
    hopReport.regressed = state.built ? regressed(state) : [];
    if (!green(state)) {
      hopReport.status = 'stuck';
      const failingIn = new Set(state.problems.map((problem) => problem.package));
      for (const [name, note] of heldBack) if (failingIn.has(name)) hopReport.notes.push(note);
      break;
    }
    hopReport.status = 'green';
    log(`upgrade: ${title} ${hop.to} builds${baseline.tests.size > 0 ? ' and every test that passed still passes' : ''}`);
  }
  return finish(report.hops.every((hop) => hop.status === 'green') ? 'upgraded' : 'stuck');

  function context(env: NodeJS.ProcessEnv): HopContext {
    return { dir, env, bin, run: (command, label) => run(command, `${(n += 1)}-${label}`, env), install: (label) => install(env, label), registry: options.registry };
  }

  /** The oldest Node every requirement admits; failing that, one the new release and the dependencies admit. */
  function pickNode(hop: H): NodeRuntime | null {
    const all = [hop.node.target, ...nodeNeeds, hop.node.current ?? '*'];
    const strict = [hop.node.target, ...nodeNeeds];
    return runtimes.find((runtime) => all.every((range) => admits(range, runtime.version))) ?? runtimes.find((runtime) => strict.every((range) => admits(range, runtime.version))) ?? null;
  }

  function green(state: State): boolean {
    return state.built && regressed(state).length === 0;
  }

  function regressed(state: State): string[] {
    if (baseline.tests.size === 0) return [];
    const diff = diffTests(baseline.tests, state.tests);
    return atParity(diff) ? [] : [...diff.regressed.map((test) => test.id), ...diff.missing];
  }

  async function install(env: NodeJS.ProcessEnv, label: string): Promise<{ ok: boolean; log: string }> {
    const result = await run(installCommand(project!.packageManager), `${(n += 1)}-install-${label}`, env);
    if (result.exitCode === 0) return { ok: true, log: result.log };
    if (project!.packageManager === 'npm' && /ERESOLVE/.test(result.log)) {
      if (!report.notes.some((note) => note.includes('--legacy-peer-deps'))) {
        report.notes.push('npm refused a peer range a held library declares; installs ran with --legacy-peer-deps. Your own `npm install` needs it too until that library is replaced.');
      }
      const legacy = await run(installCommand('npm', { legacyPeerDeps: true }), `${(n += 1)}-install-${label}-legacy`, env);
      return { ok: legacy.exitCode === 0, log: legacy.log };
    }
    return { ok: false, log: result.log };
  }

  interface Move {
    key: string;
    kind: 'library' | 'ai';
    what: string;
    reinstall: boolean;
    apply: (env: NodeJS.ProcessEnv) => Promise<{ summary?: string; costUsd?: number | null }>;
  }

  /**
   * No release of a library the build fails inside will do (ng-inline-svg's
   * open peer range admits Angular 16, its code does not): its maintained
   * drop-in fork, when one is known (replacements.ts).
   */
  async function replacementMove(name: string, installedNow: string | null, hop: H, tried: Set<string>): Promise<Move | null> {
    const known = framework.replacements?.find((entry) => entry.from === name);
    if (known === undefined || tried.has(`replace:${name}`)) return null;
    const packument = await options.registry(known.to);
    const fork = packument === null ? null : framework.newest(packument, hop);
    if (fork === null) return null;
    return {
      key: `replace:${name}`,
      kind: 'library',
      what: `replace ${name}${installedNow ? ` ${installedNow}` : ''} with ${known.to} ${fork.version} (the build fails inside it; ${known.source})`,
      reinstall: true,
      apply: async (env) => {
        const path = join(dir, 'package.json');
        const text = replaceDependency(readFileSync(path, 'utf8'), name, known.to, fork.version);
        if (text !== null) writeFileSync(path, text);
        rewriteProject(dir, name, known.to);
        await install(env, `replace-${name.replace('/', '-')}`);
        return {};
      },
    };
  }

  /** Known fixes first: an error inside a library means a different release of it. Then the AI, for the source. */
  async function nextMove(state: State, hop: H, now: JsProject, tried: Set<string>, fixer: Fixer | null): Promise<Move | null> {
    for (const fix of framework.knownFixes?.(state.problems, dir) ?? []) {
      if (tried.has(`known:${fix.key}`)) continue;
      return { key: `known:${fix.key}`, kind: 'library', what: fix.what, reinstall: false, apply: async () => (fix.apply(), {}) };
    }
    for (const problem of state.problems) {
      const name = problem.package;
      if (name === null) continue;
      if (tried.has(`library:${name}`)) {
        // A newer release was tried and did not help: its maintained fork, if there is one.
        const swap = await replacementMove(name, readInstalled(name), hop, tried);
        if (swap !== null) return swap;
        continue;
      }
      const declared = now.dependencies.find((dep) => dep.name === name);
      if (declared === undefined) continue;
      const packument = await options.registry(name);
      // Only releases the other installed packages' peer ranges admit (typescript under the Angular compiler).
      const holders = peerHolders(dir, name, now.dependencies);
      const admitted =
        packument === null
          ? null
          : { ...packument, versions: Object.fromEntries(Object.entries(packument.versions).filter(([version]) => holders.every((holder) => admits(holder.range, version)))) };
      const newest = admitted === null ? null : framework.newest(admitted, hop);
      const installedNow = readInstalled(name);
      if (newest === null || installedNow === null || !semver.gt(newest.version, installedNow)) {
        // A newer release exists, but an installed package's peer range holds this one back: say which.
        const unheld = packument === null ? null : framework.newest(packument, hop);
        if (unheld !== null && installedNow !== null && semver.gt(unheld.version, installedNow)) {
          const blocking = holders.filter((holder) => !admits(holder.range, unheld.version));
          if (blocking.length > 0) {
            heldBack.set(
              name,
              `The build fails inside ${name} ${installedNow}, and ${name} ${unheld.version} is newer, but ${blocking.map((holder) => `${holder.by} asks for ${name} ${holder.range}`).join(' and ')}. ` +
                `Moving or replacing ${blocking.map((holder) => holder.by).join(' and ')} first lets ${name} move; overriding that peer range is a decision for you.`,
            );
          }
        }
        const swap = await replacementMove(name, installedNow, hop, tried);
        if (swap !== null) return swap;
        continue;
      }
      return {
        key: `library:${name}`,
        kind: 'library',
        what: `move ${name} ${installedNow} → ${newest.version} (the build fails inside it)`,
        reinstall: true,
        apply: async (env) => {
          const path = join(dir, 'package.json');
          const text = setDependencyVersion(readFileSync(path, 'utf8'), name, newest.version);
          if (text !== null) writeFileSync(path, text);
          await install(env, `library-${name.replace('/', '-')}`);
          return {};
        },
      };
    }
    const source = state.problems.filter((problem) => problem.package === null || problem.file?.startsWith('src/'));
    const testFailures = state.built ? regressed(state) : [];
    if (fixer === null || (source.length === 0 && testFailures.length === 0)) return null;
    return {
      key: `ai:${tried.size}`,
      kind: 'ai',
      what: `AI fix for ${source.length > 0 ? `${source.length} build error(s)` : `${testFailures.length} failing test(s)`} after ${title} ${hop.to}`,
      reinstall: false,
      apply: async (env) => {
        const result = await fixer.attempt({
          repoPath,
          from: String(hop.from),
          to: String(hop.to),
          target: [],
          others: [],
          attempt: n,
          logDir,
          javaHome: '',
          mavenArgs: [],
          env,
          allowedBash: framework.allowedBash,
          prompt: framework.fixPrompt(hop, source, testFailures, framework.buildCommand(now, bin, 'dist', options.buildArgs).join(' ')),
        });
        return { summary: result.summary, costUsd: result.costUsd };
      },
    };
  }

  function readInstalled(name: string): string | null {
    try {
      return (JSON.parse(readFileSync(join(dir, 'node_modules', name, 'package.json'), 'utf8')) as { version: string }).version;
    } catch {
      return null;
    }
  }

  function finish(status: JsUpgradeReport['status']): JsUpgradeReport {
    report.status = status;
    report.minutes = Math.round((now() - started) / 60000);
    writeFileSync(join(repoPath, JS_REPORT_MD), renderJsReport(report));
    commitChanges(repoPath, `upgrade: report (${status})`, preexisting);
    return report;
  }
}

/** Point every source, style and workspace file at a library's replacement. */
function rewriteProject(dir: string, from: string, to: string): void {
  let files: string[] = [];
  try {
    files = execFileSync('git', ['ls-files'], { cwd: dir, encoding: 'utf8' }).split('\n');
  } catch {
    return;
  }
  for (const file of files.filter((f) => /\.(ts|tsx|js|jsx|mjs|html|scss|sass|css|less)$/.test(f) || /(^|\/)(angular|project)\.json$/.test(f))) {
    if (file.startsWith('node_modules/')) continue;
    const path = join(dir, file);
    const next = rewriteSpecifiers(readFileSync(path, 'utf8'), from, to);
    if (next !== null) writeFileSync(path, next);
  }
}

/** null when `next` is better than `previous`: green where it was not, or strictly fewer errors. */
export function judge(previous: State, next: State): string | null {
  if (next.built) return null;
  if (next.problems.length < previous.problems.length) return null;
  return `the build still fails (${next.problems.length} error(s), was ${previous.problems.length})`;
}

/** Node ranges an install refused for: yarn's "Expected version", npm's EBADENGINE / notsup. */
export function engineRequirements(log: string): string[] {
  const found = new Set<string>();
  for (const match of log.matchAll(/The engine "node" is incompatible with this module\. Expected version "([^"]+)"/g)) found.add(match[1]!);
  for (const match of log.matchAll(/(?:required|Required):\s*\{\s*"?node"?\s*:\s*['"]([^'"]+)['"]/g)) found.add(match[1]!);
  return [...found];
}

function lastError(log: string): string {
  const lines = log.split('\n').filter((line) => /error|ERR!|failed|not compatible|incompatible/i.test(line));
  return (lines.at(-1) ?? log.trim().split('\n').at(-1) ?? '').trim().slice(0, 300);
}

export function renderJsReport(report: JsUpgradeReport): string {
  const status: Record<JsUpgradeReport['status'], string> = {
    upgraded: `Upgraded to ${report.title} ${report.to}.`,
    stuck: 'Stopped before the target. The branch holds every hop that finished, and the work on the one that did not.',
    'baseline-broken': 'Nothing was changed: the project does not build as it is.',
    'nothing-to-do': 'Nothing to do.',
  };
  const lines = [
    `# ${report.title} upgrade: ${report.from} → ${report.to}`,
    '',
    status[report.status],
    '',
    `Branch \`${report.branch}\` from \`${report.startBranch}\` (${report.startSha.slice(0, 10)}). ${report.builds} build(s), ${report.minutes} minute(s)${report.costUsd > 0 ? `, AI cost $${report.costUsd.toFixed(2)}` : ''}.`,
    '',
    report.baseline === null
      ? ''
      : `Baseline: the build ${report.baseline.built ? 'passes' : 'fails'}; ${report.testRunner === null ? 'no test runner' : `${report.baseline.passed} of ${report.baseline.tests} ${report.testRunner} test(s) pass`}.`,
    ...report.notes.map((note) => `\n> ${note}`),
    '',
  ];
  for (const hop of report.hops) {
    const mark = hop.status === 'green' ? 'done' : hop.status === 'stuck' ? 'stopped here' : 'not started';
    lines.push(`## ${report.title} ${hop.from} → ${hop.to} (${hop.landing}): ${mark}`, '');
    if (hop.node) lines.push(`Node ${hop.node}.`, '');
    for (const step of hop.steps) {
      lines.push(`- ${step.kept ? 'kept' : 'rejected'}: ${step.what} — ${step.reason}${step.sha ? ` (\`${step.sha.slice(0, 10)}\`)` : ''}`);
      if (step.aiSummary) lines.push(`  - *the model's own account (inference):* ${step.aiSummary.split('\n')[0]?.slice(0, 400)}`);
    }
    if (hop.steps.length > 0) lines.push('');
    if (hop.companions.length > 0) {
      lines.push(`Libraries moved, each to the lowest release whose peer ranges admit this ${report.title} (npm registry):`, '');
      for (const companion of hop.companions) lines.push(`- ${companion.name} ${companion.from} → ${companion.to}${companion.alsoNeeds.length > 0 ? ` (it also asks for ${companion.alsoNeeds.join(', ')})` : ''}`);
      lines.push('');
    }
    if (hop.replacements.length > 0) {
      lines.push('Replaced: no release of these supports this version; a maintained fork with the same API does:', '');
      for (const swap of hop.replacements) lines.push(`- ${swap.from} ${swap.fromVersion} → ${swap.to} ${swap.toVersion} (${swap.source})`);
      lines.push('');
    }
    if (hop.held.length > 0) {
      lines.push(`Held: no release supports this ${report.title}, so these were left as they are. If the build breaks inside one, it needs replacing:`, '');
      for (const held of hop.held) lines.push(`- ${held.name} ${held.version}${held.peer ? ` (its newest release asks for ${held.peer})` : ' (no maintained release)'}`);
      lines.push('');
    }
    if (hop.problems.length > 0) {
      lines.push('Still failing:', '');
      for (const problem of hop.problems.slice(0, 40)) lines.push(`- ${problem.file ? `\`${problem.file}${problem.line ? `:${problem.line}` : ''}\`` : '(no file)'} ${problem.code ?? ''} ${problem.message}`.replace(/\s+/g, ' '));
      if (hop.problems.length > 40) lines.push(`- and ${hop.problems.length - 40} more`);
      lines.push('');
    }
    if (hop.regressed.length > 0) {
      lines.push('Tests that passed before and fail now:', '', ...hop.regressed.slice(0, 30).map((id) => `- ${id}`), '');
    }
    for (const note of hop.notes) lines.push(`> ${note}`, '');
  }
  lines.push('---', '', `Generated by \`upgradepilot upgrade run --to ${report.framework}@${report.to}\`. Every step above was rebuilt and kept only if the build improved and no test that passed before fails.`, '');
  return lines.join('\n');
}
