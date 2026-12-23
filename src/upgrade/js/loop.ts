/**
 * The Angular upgrade run — ADR-0050. One major at a time, on a branch:
 *
 *   baseline → for each hop: ng update (its migrations) → the libraries that
 *   support the new Angular → build and test → known fixes, then (opt-in) the
 *   AI fixer → keep only what made things better → next hop, or stop.
 *
 * Every hop ends either green — the build passes and every test that passed
 * at baseline passes — or with what is left handed back, cited. When the
 * project's tests do not run at baseline, the report says so: then only the
 * build vouches for a hop.
 */

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import semver from 'semver';

import type { Fixer } from '../fixer.js';
import { guardrailViolations } from '../fixer.js';
import { branchExists, commitChanges, currentBranch, git, gitDir, head, isGitRepo, resetTo, trackedChanges, untracked } from '../git.js';
import { atParity, diffTests, type TestResult } from '../test-reports.js';
import { newestAdmitting, planAngular, type Hop } from './angular.js';
import { parseBuildOutput, type Problem } from './build-output.js';
import { chooseNode, envFor, type NodeRuntime } from './node.js';
import { admits } from './registry.js';
import { installCommand, JsUpgradeError, readJsProject, setDependencyVersion, type JsProject } from './project.js';
import type { Registry } from './registry.js';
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
  branch?: string | undefined;
  log?: (message: string) => void;
  now?: () => number;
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
  core: string;
  status: 'green' | 'stuck' | 'not-started';
  node: string | null;
  companions: Hop['companions'];
  held: Hop['held'];
  steps: Step[];
  /** What still fails at the end of the hop. */
  problems: Problem[];
  regressed: string[];
  notes: string[];
}

export interface JsUpgradeReport {
  framework: 'angular';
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

export async function runAngularUpgrade(options: JsUpgradeOptions): Promise<JsUpgradeReport> {
  const now = options.now ?? Date.now;
  const started = now();
  const log = options.log ?? (() => {});
  const { repoPath, dir } = options;
  if (!isGitRepo(repoPath)) throw new JsUpgradeError(`${repoPath} is not a git repository; the upgrade works on a branch of it.`);
  const dirty = trackedChanges(repoPath);
  if (dirty.length > 0) throw new JsUpgradeError(`the work tree has uncommitted changes (${dirty.slice(0, 5).join(', ')}); commit or stash them first.`);
  const project = readJsProject(dir);
  if (project === null) throw new JsUpgradeError(`no package.json in ${dir}.`);
  const planned = await planAngular(project, options.targetMajor, options.registry);
  if (planned === null) throw new JsUpgradeError(`@angular/core is not installed in ${dir}/node_modules; install the project's dependencies first.`);
  if (planned.hops.length === 0) throw new JsUpgradeError(`the project is already on Angular ${planned.facts.core}.`);

  const preexisting = untracked(repoPath);
  const startBranch = currentBranch(repoPath);
  const startSha = head(repoPath);
  const branch = options.branch ?? `stratigraph/upgrade-angular-${options.targetMajor}`;
  if (branchExists(repoPath, branch)) throw new JsUpgradeError(`branch ${branch} already exists; delete it or pass --branch.`);
  const logDir = join(gitDir(repoPath), 'stratigraph-upgrade', new Date(started).toISOString().replace(/[:.]/g, '-'));
  mkdirSync(logDir, { recursive: true });
  git(repoPath, ['switch', '-q', '-c', branch]);
  log(`upgrade: Angular ${planned.facts.core} → ${options.targetMajor} in ${planned.hops.length} hop(s), on branch ${branch} (from ${startBranch} ${startSha.slice(0, 10)})`);
  log(`upgrade: logs in ${logDir}`);

  const run = options.runner(logDir);
  const testRunner = testRunnerOf(project);
  const report: JsUpgradeReport = {
    framework: 'angular',
    from: planned.facts.core,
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
      core: hop.core,
      status: 'not-started',
      node: null,
      companions: hop.companions,
      held: hop.held,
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
  const overBudget = () => report.builds >= options.maxBuilds || (now() - started) / 60000 >= options.maxMinutes;
  let n = 0;
  /** Node ranges dependencies declared when an install refused this Node. */
  const nodeNeeds: string[] = [];

  const check = async (label: string, env: NodeJS.ProcessEnv, current: JsProject): Promise<State> => {
    n += 1;
    report.builds += 1;
    const build = await run([bin('ng'), 'build', `--output-path=${join(logDir, 'dist')}`, ...options.buildArgs], `${n}-${label}-build`, env);
    const problems = parseBuildOutput(build.log);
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

  // Baseline, on a Node the current Angular runs on.
  const first = planned.hops[0]!;
  const baselineNode = chooseNode(options.runtimes, [first.node.current ?? '*']);
  if (baselineNode === null) {
    report.notes.push(`No Node.js on this machine satisfies Angular ${planned.facts.core}'s ${first.node.current}. Install one (nvm install) and run again.`);
    return finish('baseline-broken');
  }
  const baseline = await check('baseline', envFor(baselineNode), project);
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
    report.notes.push('The project has no test runner stratigraph recognises (Karma, Jest, Vitest), so only the build vouches for each hop.');
  }

  for (const [index, hop] of planned.hops.entries()) {
    const hopReport = report.hops[index]!;
    if (overBudget()) {
      report.notes.push(`The build or time budget ran out before Angular ${hop.to}.`);
      break;
    }
    // 1. ng update: the Angular packages and their migrations, on a Node that Angular and every
    // dependency accept. A dependency's own engines range is learned from the install that refuses it.
    const beforeUpdate = head(repoPath);
    let node: NodeRuntime | null = null;
    let update: CommandResult | null = null;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      node = pickNode(hop);
      if (node === null) break;
      update = await run([bin('ng'), 'update', ...hop.update, '--force', '--allow-dirty'], `${(n += 1)}-ng-update-${hop.to}`, envFor(node));
      if (update.exitCode === 0) break;
      const learned = engineRequirements(update.log).filter((range) => !admits(range, node!.version) && !nodeNeeds.includes(range));
      if (learned.length === 0) break;
      nodeNeeds.push(...learned);
      resetTo(repoPath, beforeUpdate, preexisting);
      // A failed install can leave node_modules half-replaced: put back what the lockfile says.
      await install(envFor(pickNode(hop) ?? node!), `restore-${hop.to}`);
      log(`upgrade: a dependency needs Node ${learned.join(' and ')}; trying again on another Node`);
    }
    if (node === null) {
      hopReport.status = 'stuck';
      hopReport.notes.push(
        `Angular ${hop.to} needs Node ${[hop.node.target, ...nodeNeeds].join(' and ')}; none installed satisfies that. Install one (nvm install) and run again from this branch.`,
      );
      break;
    }
    hopReport.node = node.version;
    const env = envFor(node);
    log(`upgrade: Angular ${hop.from} → ${hop.to} (${hop.core}) on Node ${node.version}`);
    if (update!.exitCode !== 0) {
      resetTo(repoPath, beforeUpdate, preexisting);
      await install(env, `restore-${hop.to}`);
      hopReport.status = 'stuck';
      hopReport.steps.push({ what: `ng update ${hop.update.join(' ')}`, kept: false, reason: `ng update failed: ${lastError(update!.log)}`, sha: null });
      hopReport.problems = parseBuildOutput(update!.log);
      break;
    }
    const updateSha = commitChanges(repoPath, `upgrade: Angular ${hop.from} → ${hop.to} (ng update ${hop.update.join(' ')}, with its migrations)`, preexisting);
    if (updateSha === null) {
      hopReport.status = 'stuck';
      hopReport.steps.push({ what: `ng update ${hop.update.join(' ')}`, kept: false, reason: 'ng update changed nothing', sha: null });
      break;
    }
    hopReport.steps.push({ what: `ng update ${hop.update.join(' ')}`, kept: true, reason: 'the Angular packages and their migrations', sha: updateSha });

    // 2. Third-party libraries that support the new Angular.
    if (hop.companions.length > 0) {
      const path = join(dir, 'package.json');
      let text = readFileSync(path, 'utf8');
      for (const companion of hop.companions) text = setDependencyVersion(text, companion.name, companion.to) ?? text;
      writeFileSync(path, text);
      const installed = await install(env, `companions-${hop.to}`);
      // A Material line that lagged core skipped its own migrations: run them now.
      for (const companion of hop.companions.filter((c) => c.name === '@angular/material' || c.name === '@angular/cdk')) {
        await run([bin('ng'), 'update', companion.name, '--migrate-only', `--from=${companion.from}`, `--to=${companion.to}`, '--allow-dirty'], `${(n += 1)}-migrate-${companion.name.replace('/', '-')}`, env);
      }
      const sha = commitChanges(
        repoPath,
        `upgrade: libraries that support Angular ${hop.to} (${hop.companions.map((c) => `${c.name} ${c.to}`).join(', ')})`,
        preexisting,
      );
      hopReport.steps.push({ what: `move ${hop.companions.length} librar${hop.companions.length === 1 ? 'y' : 'ies'} to releases that support Angular ${hop.to}`, kept: sha !== null, reason: installed ? 'their peer ranges admit the new Angular' : 'installed with warnings', sha });
    }

    // 3. Build, test, and fix until green or out of moves.
    const project = readJsProject(dir)!;
    let state = await check(`angular-${hop.to}`, env, project);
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
      const next = await check(`angular-${hop.to}-fix`, env, readJsProject(dir)!);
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
      break;
    }
    hopReport.status = 'green';
    log(`upgrade: Angular ${hop.to} builds${baseline.tests.size > 0 ? ' and every test that passed still passes' : ''}`);
  }
  return finish(report.hops.every((hop) => hop.status === 'green') ? 'upgraded' : 'stuck');

  /** The oldest Node every requirement admits; failing that, one the new Angular and the dependencies admit. */
  function pickNode(hop: Hop): NodeRuntime | null {
    const all = [hop.node.target, ...nodeNeeds, hop.node.current ?? '*'];
    const strict = [hop.node.target, ...nodeNeeds];
    return options.runtimes.find((runtime) => all.every((range) => admits(range, runtime.version))) ?? options.runtimes.find((runtime) => strict.every((range) => admits(range, runtime.version))) ?? null;
  }

  function green(state: State): boolean {
    return state.built && regressed(state).length === 0;
  }

  function regressed(state: State): string[] {
    if (baseline.tests.size === 0) return [];
    const diff = diffTests(baseline.tests, state.tests);
    return atParity(diff) ? [] : [...diff.regressed.map((test) => test.id), ...diff.missing];
  }

  async function install(env: NodeJS.ProcessEnv, label: string): Promise<boolean> {
    const result = await run(installCommand(project!.packageManager), `${(n += 1)}-install-${label}`, env);
    if (result.exitCode === 0) return true;
    if (project!.packageManager === 'npm' && /ERESOLVE/.test(result.log)) {
      report.notes.push('npm refused a peer range a held library declares; installs ran with --legacy-peer-deps. Your own `npm install` needs it too until that library is replaced.');
      return (await run(installCommand('npm', { legacyPeerDeps: true }), `${(n += 1)}-install-${label}-legacy`, env)).exitCode === 0;
    }
    return false;
  }

  interface Move {
    key: string;
    kind: 'library' | 'ai';
    what: string;
    reinstall: boolean;
    apply: (env: NodeJS.ProcessEnv) => Promise<{ summary?: string; costUsd?: number | null }>;
  }

  /** Known fixes first: an error inside a library means a different release of it. Then the AI, for the source. */
  async function nextMove(state: State, hop: Hop, now: JsProject, tried: Set<string>, fixer: Fixer | null): Promise<Move | null> {
    for (const problem of state.problems) {
      const name = problem.package;
      if (name === null || tried.has(`library:${name}`)) continue;
      const declared = now.dependencies.find((dep) => dep.name === name);
      if (declared === undefined) continue;
      const packument = await options.registry(name);
      const newest = packument === null ? null : newestAdmitting(packument, hop.core);
      const installedNow = readInstalled(name);
      if (newest === null || installedNow === null || !semver.gt(newest.version, installedNow)) continue;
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
      what: `AI fix for ${source.length > 0 ? `${source.length} build error(s)` : `${testFailures.length} failing test(s)`} after Angular ${hop.to}`,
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
          allowedBash: ['npx ng', 'npx tsc', './node_modules/.bin/ng', './node_modules/.bin/tsc'],
          prompt: angularFixPrompt(hop, source, testFailures, [bin('ng'), 'build', ...options.buildArgs].join(' ')),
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

export function angularFixPrompt(hop: Hop, problems: Problem[], failingTests: string[], buildCommand: string): string {
  const evidence = problems
    .slice(0, 25)
    .map((problem) => `- ${problem.file ? `${problem.file}${problem.line ? `:${problem.line}` : ''}` : '(no file)'}: ${problem.code ? `${problem.code} ` : ''}${problem.message}`)
    .join('\n');
  const tests = failingTests.slice(0, 15).map((id) => `- ${id}`).join('\n');
  return `You are finishing an Angular ${hop.from} → ${hop.to} upgrade of this project.
\`ng update\` has already run, with its migrations, and is committed. Third-party libraries have been moved to releases that support Angular ${hop.to}.
Fix the failures below, and only those.

${evidence ? `## Build errors\n${evidence}\n` : ''}${tests ? `## Tests that passed before the upgrade and fail now\n${tests}\n` : ''}
## Rules (a change that breaks one is rejected automatically)
- Do not delete, skip (xit, xdescribe, .skip) or weaken tests, and do not change what a test asserts.
- Do not edit node_modules, dist or other generated output.
- Do not change package.json or the lockfile; library versions are chosen outside this step.
- Make the smallest change that keeps the behaviour the application had before the upgrade.
- Do not run git. Do not install anything.
- If the right fix changes behaviour (a route, a form's validation, what a user may see or do), do not make it:
  say so in your summary and stop.

The build that will judge your change is:
  ${buildCommand}

End with a short summary: what you changed, in which files, and why. If you made no change, say why.`;
}

export function renderJsReport(report: JsUpgradeReport): string {
  const status: Record<JsUpgradeReport['status'], string> = {
    upgraded: `Upgraded to Angular ${report.to}.`,
    stuck: 'Stopped before the target. The branch holds every hop that finished, and the work on the one that did not.',
    'baseline-broken': 'Nothing was changed: the project does not build as it is.',
    'nothing-to-do': 'Nothing to do.',
  };
  const lines = [
    `# Angular upgrade: ${report.from} → ${report.to}`,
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
    lines.push(`## Angular ${hop.from} → ${hop.to} (${hop.core}): ${mark}`, '');
    if (hop.node) lines.push(`Node ${hop.node}.`, '');
    for (const step of hop.steps) {
      lines.push(`- ${step.kept ? 'kept' : 'rejected'}: ${step.what} — ${step.reason}${step.sha ? ` (\`${step.sha.slice(0, 10)}\`)` : ''}`);
      if (step.aiSummary) lines.push(`  - *the model's own account (inference):* ${step.aiSummary.split('\n')[0]?.slice(0, 400)}`);
    }
    if (hop.steps.length > 0) lines.push('');
    if (hop.companions.length > 0) {
      lines.push('Libraries moved, each to the lowest release whose peer ranges admit this Angular (npm registry):', '');
      for (const companion of hop.companions) lines.push(`- ${companion.name} ${companion.from} → ${companion.to}${companion.alsoNeeds.length > 0 ? ` (it also asks for ${companion.alsoNeeds.join(', ')})` : ''}`);
      lines.push('');
    }
    if (hop.held.length > 0) {
      lines.push('Held: no release supports this Angular, so these were left as they are. If the build breaks inside one, it needs replacing:', '');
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
  lines.push('---', '', 'Generated by `stratigraph upgrade run --to angular@N`. Every step above was rebuilt and kept only if the build improved and no test that passed before fails.', '');
  return lines.join('\n');
}
