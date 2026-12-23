/**
 * `upgradepilot upgrade plan|run` — ADR-0047.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';

import { printFeedback } from '../feedback.js';
import { info, print, warn } from '../log.js';
import { discoverJavaRuntimes, inspectJavaHome, type JavaRuntime } from '../toolchain/java.js';
import { claudeCodeFixer } from '../upgrade/fixer.js';
import { runUpgrade, UpgradeError } from '../upgrade/loop.js';
import { createMaven } from '../upgrade/maven.js';
import { detectBuildTool } from '../upgrade/build-tool.js';
import { wrapperGradleVersion } from '../upgrade/gradle.js';
import { javaMajor } from '../upgrade/pom.js';
import { gradleJdkRange } from '../toolchain/classpath.js';
import { REPORT_MD, type UpgradeReport } from '../upgrade/report.js';
import { planUpgrade, renderPlan, type Plan } from '../upgrade/survey.js';
import { fetchBootLines } from '../upgrade/boot-version.js';
import { resolveTarget, TARGETS, type UpgradeTarget } from '../upgrade/targets.js';
import { chooseJdks } from '../upgrade/maven.js';
import { planAngular, type Hop as AngularHop } from '../upgrade/js/angular.js';
import { ANGULAR, REACT } from '../upgrade/js/frameworks.js';
import { planReact, type ReactHop } from '../upgrade/js/react.js';
import { JS_REPORT_MD, JsUpgradeError, runJsUpgrade, type Framework, type JsUpgradeReport } from '../upgrade/js/loop.js';
import { chooseNode, discoverNodeRuntimes, type NodeRuntime } from '../upgrade/js/node.js';
import { readJsProject, type JsProject } from '../upgrade/js/project.js';
import { npmRegistry, projectRegistry } from '../upgrade/js/registry.js';
import { createRunner } from '../upgrade/js/run.js';
import { testRunnerOf } from '../upgrade/js/tests.js';

export { UpgradeError };

export interface UpgradeCommandOptions {
  repo?: string | undefined;
  to: string;
  javaHome?: string | undefined;
  baselineJavaHome?: string | undefined;
  mavenArgs?: string | undefined;
}

export interface UpgradeRunOptions extends UpgradeCommandOptions {
  ai?: string | undefined;
  maxBuilds?: number | undefined;
  maxMinutes?: number | undefined;
  attemptsPerCategory?: number | undefined;
  aiBudgetUsd?: number | undefined;
  aiModel?: string | undefined;
  /** Let the Claude Code CLI use ANTHROPIC_API_KEY instead of the user's login. */
  aiUseApiKey?: boolean | undefined;
  branch?: string | undefined;
  buildTimeoutMinutes?: number | undefined;
  rewriteSpring?: string | undefined;
  rewritePlugin?: string | undefined;
  /** How the application starts locally, and a URL that answers once it has. */
  start?: string | undefined;
  startUrl?: string | undefined;
  startTimeoutMinutes?: number | undefined;
}

/** A fixed recipe line needs no network; 4.1, 4.2 and `latest` read Boot's releases from Maven Central. */
export async function target(to: string, lines: () => Promise<Map<string, string>> = () => fetchBootLines()): Promise<UpgradeTarget> {
  if (TARGETS[to] !== undefined && to !== 'latest') return TARGETS[to]!;
  info('upgrade: reading Spring Boot\'s released versions from Maven Central');
  const released = await lines().catch(() => null);
  try {
    return resolveTarget(to, released);
  } catch (error) {
    throw new UpgradeError((error as Error).message);
  }
}

function runtimeAt(home: string): JavaRuntime {
  const runtime = inspectJavaHome(resolve(home), 'config');
  if (!runtime) throw new UpgradeError(`no JDK at ${home}`);
  return runtime;
}

function homeOf(runtime: JavaRuntime): string {
  return runtime.home ?? dirname(dirname(runtime.javaBin));
}

export async function runUpgradePlan(options: UpgradeCommandOptions): Promise<Plan> {
  const repoPath = resolve(options.repo ?? '.');
  const plan = planUpgrade(repoPath, await target(options.to));
  print(renderPlan(plan));
  return plan;
}

export async function runUpgradeRun(options: UpgradeRunOptions): Promise<UpgradeReport> {
  const repoPath = resolve(options.repo ?? '.');
  const upgradeTarget = await target(options.to);
  const tool = detectBuildTool(repoPath);
  if (tool === null) throw new UpgradeError(`no pom.xml or build.gradle in ${repoPath}; the upgrade supports Maven and Gradle projects.`);
  const runtimes = discoverJavaRuntimes();
  const declared = javaMajor(tool.facts.javaVersion);
  // Gradle runs only on a range of JDKs per version: the baseline (and the
  // recipe, which runs before the wrapper moves) needs one the current
  // wrapper accepts.
  const gradleRange = tool.kind === 'gradle' && tool.facts.gradleVersion !== null ? gradleJdkRange(tool.facts.gradleVersion) : null;
  const choice = chooseJdks(declared, upgradeTarget.minJava, runtimes, gradleRange);
  const baselineJdk = options.baselineJavaHome ? runtimeAt(options.baselineJavaHome) : choice.baseline;
  const targetJdk = options.javaHome ? runtimeAt(options.javaHome) : choice.target;
  if (baselineJdk === null || targetJdk === null) throw new UpgradeError(choice.notes.join('; '));
  // Gradle, after the recipe: the wrapper may now be newer, and the JDK
  // follows it — the lowest 17+ (or declared) JDK that wrapper runs on.
  const targetJavaHome = (): string => {
    if (tool.kind !== 'gradle' || options.javaHome) return homeOf(targetJdk);
    const version = wrapperGradleVersion(repoPath);
    if (version === null) return homeOf(targetJdk);
    const range = gradleJdkRange(version);
    const floor = Math.max(upgradeTarget.minJava, declared ?? 0);
    const fit = [...runtimes].sort((a, b) => a.major - b.major).find((jdk) => jdk.major >= floor && jdk.major <= range.max && jdk.major >= range.min);
    return homeOf(fit ?? targetJdk);
  };
  if (targetJdk.major < upgradeTarget.minJava) {
    throw new UpgradeError(`Spring Boot ${upgradeTarget.boot} needs JDK ${upgradeTarget.minJava}+; ${targetJdk.version} was given.`);
  }
  if (options.ai !== undefined && options.ai !== 'claude-code') {
    throw new UpgradeError(`unknown --ai "${options.ai}"; supported: claude-code`);
  }

  const mavenArgs = (options.mavenArgs ?? '').split(/\s+/).filter(Boolean);
  const timeoutMs = (options.buildTimeoutMinutes ?? 30) * 60000;

  warn(
    `upgrade: this builds the project. ${tool.kind === 'gradle' ? 'Gradle' : 'Maven'} will download the OpenRewrite plugin and the ` +
      'dependencies of the new versions. Work happens on a new branch; nothing is pushed.',
  );
  if (options.ai === 'claude-code') {
    warn(
      'upgrade: --ai claude-code: the Claude Code CLI will read and edit this repository\'s source under your ' +
        'Claude account. Source code leaves this machine for the model. Every change it makes is rebuilt and ' +
        'kept only if the build improves.',
    );
  }
  info(
    `upgrade: ${tool.kind}${tool.facts.gradleVersion ? ` ${tool.facts.gradleVersion}` : ''}; baseline on JDK ${baselineJdk.version}, ` +
      `upgrade on JDK ${tool.kind === 'gradle' ? `${targetJdk.version}+ (following the wrapper)` : targetJdk.version}`,
  );

  const report = await runUpgrade({
    repoPath,
    target: upgradeTarget,
    tool,
    baselineMaven: (logDir) => createMaven({ repoPath, tool: tool.kind, javaHome: homeOf(baselineJdk), logDir, extraArgs: mavenArgs, timeoutMs }),
    targetMaven: (logDir) => createMaven({ repoPath, tool: tool.kind, javaHome: targetJavaHome, logDir, extraArgs: mavenArgs, timeoutMs }),
    targetJavaHome: homeOf(targetJdk),
    mavenArgs,
    fixer:
      options.ai === 'claude-code'
        ? claudeCodeFixer({
            maxBudgetUsd: options.aiBudgetUsd ?? 5,
            timeoutMs: 30 * 60000,
            model: options.aiModel,
            useApiKey: options.aiUseApiKey,
          })
        : null,
    maxBuilds: options.maxBuilds ?? 25,
    maxMinutes: options.maxMinutes ?? 180,
    attemptsPerCategory: options.attemptsPerCategory ?? 2,
    branch: options.branch,
    rewriteSpring: options.rewriteSpring,
    rewritePlugin: options.rewritePlugin,
    start:
      options.start !== undefined && options.startUrl !== undefined
        ? { command: options.start, url: options.startUrl, timeoutMs: (options.startTimeoutMinutes ?? 5) * 60000 }
        : undefined,
  });

  print('');
  print(`upgrade: ${report.status} — see ${REPORT_MD} on branch ${report.branch}`);
  if (report.final) {
    print(
      `  tests: ${report.final.passed}/${report.final.tests} pass (baseline ${report.baseline?.passed}/${report.baseline?.tests}); ` +
        `${report.final.regressed?.length ?? 0} passed before and fail now`,
    );
  }
  const decisions = report.remaining.filter((handoff) => handoff.disposition === 'decision').length;
  const unresolved = report.remaining.length - decisions;
  if (decisions > 0) print(`  ${decisions} decision(s) for you, with options, in the report`);
  if (unresolved > 0) print(`  ${unresolved} failure group(s) the automatic fixes could not resolve`);
  print(`  commits: ${report.commits.map((commit) => `${commit.layer} ${commit.sha.slice(0, 8)}`).join(', ')}`);
  printFeedback('upgrade');
  return report;
}

// ---- Angular (ADR-0050) ---------------------------------------------------

export interface JsTarget {
  framework: 'angular' | 'react';
  major: number;
}

/** `angular@19`, `react-19`, `react19`; null for a Spring Boot target. */
export function parseJsTarget(to: string): JsTarget | null {
  const match = /^(angular|react)[@-]?(\d{1,3})$/i.exec(to.trim());
  return match ? { framework: match[1]!.toLowerCase() as JsTarget['framework'], major: Number(match[2]) } : null;
}

function frameworkOf(target: JsTarget): Framework<ReactHop> | Framework<AngularHop> {
  return target.framework === 'react' ? REACT : ANGULAR;
}

/** The folder holding the app's package.json: the repository, or one at most two levels down. */
export function angularDir(repoPath: string, dir?: string, core = '@angular/core'): string {
  if (dir !== undefined) return resolve(repoPath, dir);
  const pattern = new RegExp(`"${core.replace(/[/@]/g, '\\$&')}"\\s*:`);
  const hasAngular = (path: string) => {
    try {
      return pattern.test(readFileSync(join(path, 'package.json'), 'utf8'));
    } catch {
      return false;
    }
  };
  if (hasAngular(repoPath)) return repoPath;
  const skip = new Set(['node_modules', '.git', 'dist', 'build', 'target']);
  const children = (path: string) =>
    readdirSync(path, { withFileTypes: true })
      .filter((entry) => entry.isDirectory() && !skip.has(entry.name) && !entry.name.startsWith('.'))
      .map((entry) => join(path, entry.name));
  for (const child of children(repoPath)) {
    if (hasAngular(child)) return child;
    for (const grandchild of children(child)) if (hasAngular(grandchild)) return grandchild;
  }
  throw new UpgradeError(`no package.json with ${core} in ${repoPath} or two levels below it; pass --dir.`);
}

export async function runAngularPlan(repo: string | undefined, target: JsTarget, dir?: string): Promise<unknown> {
  const repoPath = resolve(repo ?? '.');
  const framework = frameworkOf(target);
  const projectDir = angularDir(repoPath, dir, framework.core);
  const project = readJsProject(projectDir)!;
  const registry = projectRegistry(projectDir);
  info(`upgrade: reading ${registry} for the releases of ${project.dependencies.length} dependencies (package names only)`);
  const where = relative(repoPath, projectDir) || '.';
  const fail = (error: unknown) => {
    throw error instanceof JsUpgradeError ? new UpgradeError(error.message) : error;
  };
  if (target.framework === 'react') {
    const planned = await planReact(project, target.major, npmRegistry(registry)).catch(fail);
    if (planned === null) throw new UpgradeError(`react is not installed in ${projectDir}/node_modules; install the project's dependencies first.`);
    print(renderReactPlan(planned, project, where));
    return planned;
  }
  const planned = await planAngular(project, target.major, npmRegistry(registry)).catch(fail);
  if (planned === null) throw new UpgradeError(`@angular/core is not installed in ${projectDir}/node_modules; install the project's dependencies first.`);
  print(renderAngularPlan(planned, discoverNodeRuntimes(), project, where));
  return planned;
}

export function renderReactPlan(planned: NonNullable<Awaited<ReturnType<typeof planReact>>>, project: JsProject, where: string): string {
  const { facts, hops } = planned;
  const lines = [`React ${facts.react} → ${hops.at(-1)?.to ?? facts.major} (${where}, ${project.packageManager}), one major at a time:`, ''];
  if (hops.length === 0) lines.push('  already there; nothing to do.');
  for (const hop of hops) {
    lines.push(`${hop.from} → ${hop.to} (${hop.landing})`);
    for (const entry of hop.set) lines.push(`  set    ${entry.name} ${entry.from} → ${entry.to}`);
    for (const codemod of hop.codemods) lines.push(`  run    ${codemod.what}`);
    if (hop.rootApi) lines.push('  edit   ReactDOM.render / hydrate → createRoot / hydrateRoot in the entry files');
    for (const companion of hop.companions) lines.push(`  move   ${companion.name} ${companion.from} → ${companion.to}`);
    for (const held of hop.held) lines.push(`  held   ${held.name} ${held.version}: no release supports React ${hop.to}${held.peer ? ` (newest asks for ${held.peer})` : ''}`);
    lines.push('');
  }
  if (facts.reactScripts !== null) lines.push(`Create React App (react-scripts ${facts.reactScripts}) is no longer maintained; moving it to Vite is a separate step.`);
  if (facts.next !== null) lines.push(`Next.js ${facts.next}: its own majors move React too; upgrade Next.js rather than React directly.`);
  const runner = testRunnerOf(project);
  lines.push(runner === null ? 'No test runner found: only the build will vouch for each hop.' : `Tests: ${runner}. A hop is kept only if every test that passed before still passes.`);
  lines.push(`Run it: upgradepilot upgrade run --to react@${hops.at(-1)?.to ?? facts.major}${where === '.' ? '' : ` --dir ${where}`}`);
  return lines.join('\n');
}

export function renderAngularPlan(planned: NonNullable<Awaited<ReturnType<typeof planAngular>>>, runtimes: NodeRuntime[], project: JsProject, where: string): string {
  const lines = [`Angular ${planned.facts.core} → ${planned.hops.at(-1)?.to ?? planned.facts.major} (${where}, ${project.packageManager}), one major at a time:`, ''];
  if (planned.hops.length === 0) lines.push('  already there; nothing to do.');
  const runner = testRunnerOf(project);
  for (const hop of planned.hops) {
    const node = chooseNode(runtimes, [hop.node.target, hop.node.current ?? '*']);
    lines.push(`${hop.from} → ${hop.to} (${hop.landing}) — Node ${node ? node.version : `${hop.node.target}: NOT INSTALLED`}`);
    lines.push(`  ng update ${hop.update.join(' ')}`);
    for (const companion of hop.companions) {
      lines.push(`  move   ${companion.name} ${companion.from} → ${companion.to}${companion.alsoNeeds.length ? ` (also asks for ${companion.alsoNeeds.join(', ')})` : ''}`);
    }
    for (const swap of hop.replacements) lines.push(`  swap   ${swap.from} ${swap.fromVersion} → ${swap.to} ${swap.toVersion} (maintained fork, same API)`);
    for (const held of hop.held) lines.push(`  held   ${held.name} ${held.version}: no release supports Angular ${hop.to}${held.peer ? ` (newest asks for ${held.peer})` : ''}`);
    lines.push('');
  }
  const heldEverywhere = [...new Set(planned.hops.flatMap((hop) => hop.held.map((held) => held.name)))];
  if (heldEverywhere.length > 0) lines.push(`Libraries to replace eventually (no release supports the target): ${heldEverywhere.join(', ')}.`);
  lines.push(
    runner === null
      ? 'No test runner found (Karma, Jest, Vitest): only the build will vouch for each hop.'
      : `Tests: ${runner}. A hop is kept only if every test that passed before still passes.`,
  );
  lines.push(`Run it: upgradepilot upgrade run --to angular@${planned.hops.at(-1)?.to ?? planned.facts.major}${where === '.' ? '' : ` --dir ${where}`}`);
  return lines.join('\n');
}

export interface AngularRunOptions {
  repo?: string | undefined;
  dir?: string | undefined;
  target: JsTarget;
  ai?: string | undefined;
  aiBudgetUsd?: number | undefined;
  aiModel?: string | undefined;
  aiUseApiKey?: boolean | undefined;
  maxBuilds?: number | undefined;
  maxMinutes?: number | undefined;
  attempts?: number | undefined;
  buildArgs?: string | undefined;
  branch?: string | undefined;
  buildTimeoutMinutes?: number | undefined;
}

export async function runAngularRun(options: AngularRunOptions): Promise<JsUpgradeReport> {
  const repoPath = resolve(options.repo ?? '.');
  const framework = frameworkOf(options.target);
  const dir = angularDir(repoPath, options.dir, framework.core);
  if (options.ai !== undefined && options.ai !== 'claude-code') throw new UpgradeError(`unknown --ai "${options.ai}"; supported: claude-code`);
  warn(`upgrade: this installs packages and builds the project, one ${framework.title} major at a time. Work happens on a new branch; nothing is pushed.`);
  if (options.ai === 'claude-code') {
    warn("upgrade: --ai claude-code: the Claude Code CLI will read and edit this repository's source under your Claude account. Source code leaves this machine for the model. Every change it makes is rebuilt and kept only if the build improves.");
  }
  const timeoutMs = (options.buildTimeoutMinutes ?? 30) * 60000;
  try {
    const report = await runJsUpgrade(framework as Framework, {
      repoPath,
      dir,
      targetMajor: options.target.major,
      registry: npmRegistry(projectRegistry(dir)),
      runtimes: discoverNodeRuntimes(),
      runner: (logDir) => createRunner({ dir, logDir, timeoutMs }),
      fixer:
        options.ai === 'claude-code'
          ? claudeCodeFixer({ maxBudgetUsd: options.aiBudgetUsd ?? 5, timeoutMs: 30 * 60000, model: options.aiModel, useApiKey: options.aiUseApiKey })
          : null,
      maxBuilds: options.maxBuilds ?? 40,
      maxMinutes: options.maxMinutes ?? 240,
      attempts: options.attempts ?? 2,
      buildArgs: (options.buildArgs ?? '').split(/\s+/).filter(Boolean),
      preferNode: process.versions.node,
      branch: options.branch,
      log: info,
    });
    print('');
    print(`upgrade: ${report.status} — see ${JS_REPORT_MD} on branch ${report.branch}`);
    for (const hop of report.hops.filter((h) => h.status !== 'not-started')) {
      print(`  ${report.title} ${hop.to}: ${hop.status}${hop.problems.length > 0 ? `, ${hop.problems.length} error(s) left` : ''}${hop.regressed.length > 0 ? `, ${hop.regressed.length} test(s) now fail` : ''}`);
    }
    printFeedback('upgrade');
    return report;
  } catch (error) {
    if (error instanceof JsUpgradeError) throw new UpgradeError(error.message);
    throw error;
  }
}
