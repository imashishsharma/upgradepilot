/**
 * `stratigraph security --fix`: apply the security fixes that cannot change
 * behaviour, on a branch of their own, and keep each only if the project
 * still builds and every test that passed before still passes (ADR-0049).
 *
 * Fixable: a vulnerable dependency declared directly in the build file with a
 * fix in the same major line; stack traces off in production configs;
 * java.util.Random replaced by SecureRandom where it makes security values.
 * Everything else — a committed secret, CORS, a version a BOM manages, a new
 * major version — is a decision, written to SECURITY-FIXES.md with the steps.
 */

import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

import type { Db } from '../db/database.js';
import { readSecurityView, type SecurityView } from '../analysis/security-view.js';
import { detectBuildTool, type BuildTool } from '../upgrade/build-tool.js';
import { categoriseBuildFailure } from '../upgrade/categories.js';
import {
  branchExists,
  commitChanges,
  currentBranch,
  git,
  gitDir,
  head,
  isGitRepo,
  resetTo,
  trackedChanges,
  untracked,
} from '../upgrade/git.js';
import type { Maven } from '../upgrade/maven.js';
import { clearTestReports, diffTests, readTestReports, type TestResult } from '../upgrade/test-reports.js';
import { addGradleConstraint, addMavenManaged, bumpGradle, bumpMaven, hideStackTraces, secureRandom } from './edits.js';
import { compareVersions } from './osv.js';

export const FIX_REPORT = 'SECURITY-FIXES.md';

export class SecurityFixError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SecurityFixError';
  }
}

export interface Fix {
  id: string;
  description: string;
  /** Applies the change to the working tree as it is now; false when it no longer applies. */
  apply: (repoPath: string) => boolean;
  /** A pin that must show in the resolved classpath to count (something may override it). */
  expect?: { name: string; atLeast: string };
}

export interface Decision {
  title: string;
  why: string;
  steps: string;
}

export interface FixReport {
  branch: string;
  baselineTests: number;
  applied: Array<{ fix: Fix; sha: string | null }>;
  rejected: Array<{ fix: Fix; reason: string }>;
  decisions: Decision[];
  builds: number;
  status: 'fixed' | 'nothing-to-fix' | 'baseline-broken' | 'no-build';
}

export interface FixOptions {
  db: Db;
  runId: number;
  repoPath: string;
  /** Builds and tests the project (the upgrade agent's runner). */
  maven: (logDir: string) => Maven;
  /** Resolved versions after a build, name → version, to confirm pins took effect; null when unknown. */
  resolved?: ((repoPath: string) => Map<string, string> | null) | undefined;
  branch?: string | undefined;
  log?: (message: string) => void;
}

export async function runSecurityFix(options: FixOptions): Promise<FixReport> {
  const { repoPath } = options;
  const log = options.log ?? (() => {});
  if (!isGitRepo(repoPath)) throw new SecurityFixError(`${repoPath} is not a git repository; fixes are made on a branch of it.`);
  const dirty = trackedChanges(repoPath);
  if (dirty.length > 0) throw new SecurityFixError(`the work tree has uncommitted changes (${dirty.slice(0, 5).join(', ')}); commit or stash them first.`);

  const view = readSecurityView(options.db, options.runId);
  const tool = detectBuildTool(repoPath);
  const { fixes, decisions } = plan(repoPath, view, tool);

  const branch = options.branch ?? 'stratigraph/security-fixes';
  const report: FixReport = { branch, baselineTests: 0, applied: [], rejected: [], decisions, builds: 0, status: 'nothing-to-fix' };
  if (tool === null) {
    report.status = 'no-build';
    return report;
  }
  if (branchExists(repoPath, branch)) throw new SecurityFixError(`branch ${branch} already exists; delete it or pass --branch.`);
  const preexisting = untracked(repoPath);
  const start = `${currentBranch(repoPath)} ${head(repoPath).slice(0, 10)}`;
  git(repoPath, ['switch', '-q', '-c', branch]);
  log(`security: fixing on branch ${branch} (from ${start}); ${fixes.length} fix(es) to try, ${decisions.length} decision(s) for you`);

  const logDir = join(gitDir(repoPath), 'stratigraph-security', new Date().toISOString().replace(/[:.]/g, '-'));
  mkdirSync(logDir, { recursive: true });
  const maven = options.maven(logDir);
  let verify = tool.verify;
  let n = 0;
  const build = async (label: string) => {
    clearTestReports(repoPath);
    const result = await maven(verify, `${label}-${(n += 1)}`);
    report.builds += 1;
    return { log: tool.parse(result.log, repoPath), tests: readTestReports(repoPath), result };
  };

  if (fixes.length > 0) {
    // Baseline: the reference every fix is judged against.
    let baseline = await build('baseline');
    if (!baseline.log.success) {
      // A check that already fails is the project's (the upgrade agent does the same).
      const checks = baseline.log.failures.every((failure) => /^(formatting-check|static-check)$/.test(categoriseBuildFailure(failure).id));
      const skip = checks ? tool.checkSkip(baseline.log.failures) : null;
      if (skip && skip.length > 0) {
        verify = [...verify, ...skip];
        baseline = await build('baseline-checks-skipped');
      }
    }
    if (!baseline.log.success) {
      report.status = 'baseline-broken';
      log(`security: the project does not build before any fix (${baseline.result.logPath}); nothing was changed`);
      return finish();
    }
    report.baselineTests = [...baseline.tests.values()].filter((test) => test.outcome === 'passed').length;
    log(`security: baseline ${report.baselineTests} passing test(s)`);

    // All at once, then halves of whatever breaks: n fixes cost about log n builds when most are fine.
    let lastGood = head(repoPath);
    const trySet = async (set: Fix[]): Promise<void> => {
      const appliedHere = set.filter((fix) => fix.apply(repoPath));
      for (const fix of set.filter((f) => !appliedHere.includes(f))) report.rejected.push({ fix, reason: 'no longer applies' });
      if (appliedHere.length === 0) return;
      const after = await build('fix');
      const verdict = judge(baseline.tests, after.log.success, after.tests);
      if (verdict === null) {
        // A pin something overrode builds green and fixes nothing: drop it, and say so.
        const versions = appliedHere.some((fix) => fix.expect) ? (options.resolved?.(repoPath) ?? null) : null;
        const ineffective = appliedHere.filter((fix) => {
          if (!fix.expect) return false;
          const now = versions?.get(fix.expect.name);
          return now === undefined || compareVersions(now, fix.expect.atLeast) < 0;
        });
        for (const fix of ineffective) {
          report.rejected.push({
            fix,
            reason: versions === null ? 'the resolved version could not be checked' : `the build still resolves ${fix.expect!.name} ${versions.get(fix.expect!.name) ?? '(absent)'}: something overrides the pin`,
          });
        }
        resetTo(repoPath, lastGood, preexisting);
        for (const fix of appliedHere.filter((f) => !ineffective.includes(f))) {
          fix.apply(repoPath);
          const sha = commitChanges(repoPath, `security: ${fix.description}`, preexisting);
          report.applied.push({ fix, sha });
          if (sha) lastGood = sha;
        }
        log(`security: kept ${appliedHere.length} fix(es)`);
        return;
      }
      resetTo(repoPath, lastGood, preexisting);
      if (appliedHere.length === 1) {
        report.rejected.push({ fix: appliedHere[0]!, reason: verdict });
        log(`security: rejected ${appliedHere[0]!.description} (${verdict})`);
        return;
      }
      const half = Math.ceil(appliedHere.length / 2);
      await trySet(appliedHere.slice(0, half));
      await trySet(appliedHere.slice(half));
    };
    await trySet(fixes);
    report.status = report.applied.length > 0 ? 'fixed' : 'nothing-to-fix';
  }
  return finish();

  function finish(): FixReport {
    writeFileSync(join(repoPath, FIX_REPORT), render(report));
    commitChanges(repoPath, `security: report (${report.status})`, preexisting);
    return report;
  }
}

/** null when `after` keeps every baseline-passing test passing and the build green. */
export function judge(baseline: Map<string, TestResult>, built: boolean, after: Map<string, TestResult>): string | null {
  if (!built) return 'the build failed';
  const diff = diffTests(baseline, after);
  if (diff.regressed.length > 0) return `${diff.regressed.length} passing test(s) now fail (${diff.regressed[0]!.id})`;
  if (diff.missing.length > 0) return `${diff.missing.length} test(s) that ran before did not run`;
  return null;
}

interface Planned {
  fixes: Fix[];
  decisions: Decision[];
}

export function plan(repoPath: string, view: SecurityView, tool: BuildTool | null): Planned {
  const fixes: Fix[] = [];
  const decisions: Decision[] = [];
  const read = (file: string) => {
    try {
      return readFileSync(join(repoPath, file), 'utf8');
    } catch {
      return null;
    }
  };

  for (const dep of view.dependencies) {
    const [coordinates = '', version = ''] = dep.title.replace(/ \(development only\)/, '').split(/:\s/)[0]!.split(' ');
    const isMaven = coordinates.includes(':');
    const [group, artifact] = coordinates.split(':') as [string, string];
    const to = dep.fixVersion;
    const editable =
      isMaven && tool !== null && dep.disposition === 'fixable' && dep.direct && to !== null
        ? tool.kind === 'gradle'
          ? bumpGradle(read(tool.facts.buildFile) ?? '', read('gradle.properties'), group, artifact, version, to) !== null
          : bumpMaven(read('pom.xml') ?? '', group, artifact, version, to) !== null
        : false;
    // A transitive dependency with a same-major fix: pin it, and confirm the pin took effect.
    if (!editable && isMaven && tool !== null && dep.disposition === 'fixable' && !dep.direct && to !== null) {
      const because = dep.advisories.map((a) => a.id).slice(0, 2).join(', ');
      fixes.push({
        id: `pin:${coordinates}`,
        description: `pin transitive ${coordinates} ${version} → ${to} (${because})`,
        expect: { name: coordinates, atLeast: to },
        apply: (root) => {
          const file = tool.kind === 'gradle' ? tool.facts.buildFile : 'pom.xml';
          return edit(root, file, (text) =>
            tool.kind === 'gradle'
              ? addGradleConstraint(text, group, artifact, to, because, tool.facts.kotlinDsl)
              : addMavenManaged(text, group, artifact, to),
          );
        },
      });
      continue;
    }
    if (editable && tool !== null && to !== null) {
      fixes.push({
        id: `dep:${coordinates}`,
        description: `upgrade ${coordinates} ${version} → ${to} (${dep.advisories.map((a) => a.id).slice(0, 3).join(', ')})`,
        apply: (root) => {
          const at = (file: string) => {
            try {
              return readFileSync(join(root, file), 'utf8');
            } catch {
              return null;
            }
          };
          if (tool.kind === 'gradle') {
            const edited = bumpGradle(at(tool.facts.buildFile) ?? '', at('gradle.properties'), group, artifact, version, to);
            if (edited === null) return false;
            writeFileSync(join(root, tool.facts.buildFile), edited.script);
            if (edited.properties !== null) writeFileSync(join(root, 'gradle.properties'), edited.properties);
            return true;
          }
          const edited = bumpMaven(at('pom.xml') ?? '', group, artifact, version, to);
          if (edited === null) return false;
          writeFileSync(join(root, 'pom.xml'), edited);
          return true;
        },
      });
      continue;
    }
    decisions.push({
      title: dep.title,
      why: dep.why,
      steps:
        to === null
          ? 'No single release fixes every advisory yet. Read each advisory for a workaround, or replace the library.'
          : !dep.direct
            ? `It is brought in by another dependency. Pin it to ${to} with a dependency constraint (Gradle \`constraints\`, Maven \`<dependencyManagement>\`), or upgrade what brings it in.`
            : dep.disposition !== 'fixable'
              ? `The fix, ${to}, is a new major version: read its migration notes, then upgrade.`
              : `Its version is not written in the build file (a BOM, such as Spring Boot's, manages it). Upgrade the BOM, or override the version property, to reach ${to}.`,
    });
  }

  for (const issue of view.issues) {
    const files = [...new Set(issue.at.map((at) => at.split(':')[0]!))];
    if (issue.rule === 'config-stacktrace') {
      for (const file of files) {
        fixes.push({
          id: `stacktrace:${file}`,
          description: `hide stack traces in error responses (${file})`,
          apply: (root) => edit(root, file, hideStackTraces),
        });
      }
    } else if (issue.rule === 'crypto-insecure-random') {
      for (const file of files) {
        fixes.push({
          id: `random:${file}`,
          description: `make security values with SecureRandom (${file})`,
          apply: (root) => edit(root, file, secureRandom),
        });
      }
    } else if (issue.disposition !== 'fixable') {
      decisions.push({ title: issue.title, why: issue.why, steps: issue.fix });
    }
  }
  return { fixes, decisions };
}

function edit(root: string, file: string, transform: (text: string) => string | null): boolean {
  try {
    const text = readFileSync(join(root, file), 'utf8');
    const next = transform(text);
    if (next === null) return false;
    writeFileSync(join(root, file), next);
    return true;
  } catch {
    return false;
  }
}

function render(report: FixReport): string {
  const lines = [
    '# Security fixes',
    '',
    `Branch \`${report.branch}\`. ${report.builds} build(s). Every fix below was kept only because the project still built and ` +
      `all ${report.baselineTests} test(s) that passed before still passed.`,
    '',
    '## Applied',
    '',
    ...(report.applied.length === 0 ? ['None.'] : report.applied.map(({ fix, sha }) => `- ${fix.description}${sha ? ` (\`${sha.slice(0, 10)}\`)` : ''}`)),
    '',
    '## Tried and rejected',
    '',
    ...(report.rejected.length === 0 ? ['None.'] : report.rejected.map(({ fix, reason }) => `- ${fix.description}: ${reason}`)),
    '',
    '## Needs your decision',
    '',
    'These change behaviour, deployment or who can access what, so nothing was changed. Each has the steps.',
    '',
    ...report.decisions.flatMap((decision) => [`### ${decision.title}`, '', decision.why, '', `**Steps:** ${decision.steps}`, '']),
    '---',
    '',
    'Generated by `stratigraph security --fix`. Secret values are never written here.',
    '',
  ];
  return lines.join('\n');
}
