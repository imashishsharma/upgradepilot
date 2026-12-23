/**
 * `upgradepilot security --fix`: apply the security fixes that cannot change
 * behaviour, on a branch of their own, and keep each only if the project
 * still builds and every test that passed before still passes (ADR-0049).
 *
 * Fixable: a vulnerable dependency with a fix in the same major line (bumped
 * where the build declares it, otherwise pinned, its whole release family
 * with it); stack traces off in production configs; java.util.Random
 * replaced by SecureRandom where it makes security values. Everything else —
 * a committed secret, CORS, a Spring Boot or Spring Security line, a new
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
import { startsUp, type StartCheck } from '../upgrade/start-check.js';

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
  /** Pins that must show in the resolved classpath to count (something may override them). */
  expect?: { names: string[]; atLeast: string };
}

export interface Decision {
  title: string;
  why: string;
  steps: string;
  /** Decisions about one library line (`group@5.2`) are shown as one. */
  group?: string;
}

export interface FixReport {
  branch: string;
  baselineTests: number;
  /** Whether every kept set was also started (`--start`); why not, when it was not. */
  startup: { checked: boolean; note: string };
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
  /** Start the application after each green set, and keep the set only if it still answers. */
  start?: StartCheck | undefined;
  /** Injectable for tests. */
  startsUp?: typeof startsUp;
}

export async function runSecurityFix(options: FixOptions): Promise<FixReport> {
  const { repoPath } = options;
  const log = options.log ?? (() => {});
  if (!isGitRepo(repoPath)) throw new SecurityFixError(`${repoPath} is not a git repository; fixes are made on a branch of it.`);
  const dirty = trackedChanges(repoPath);
  if (dirty.length > 0) throw new SecurityFixError(`the work tree has uncommitted changes (${dirty.slice(0, 5).join(', ')}); commit or stash them first.`);

  const view = readSecurityView(options.db, options.runId);
  const tool = detectBuildTool(repoPath);
  // The classpath before any fix: it defines release families, and it is what side effects are measured against.
  const before = options.resolved?.(repoPath) ?? null;
  const { fixes, decisions } = plan(repoPath, view, tool, before);

  const branch = options.branch ?? 'upgradepilot/security-fixes';
  const report: FixReport = {
    branch,
    baselineTests: 0,
    startup: { checked: false, note: 'Start-up was not checked: pass --start and --start-url so each fix is also kept only if the application still starts.' },
    applied: [],
    rejected: [],
    decisions,
    builds: 0,
    status: 'nothing-to-fix',
  };
  const start = options.start;
  const startCheck = options.startsUp ?? startsUp;
  let starts = 0;
  const boots = async (label: string) => startCheck(start!, repoPath, process.env, join(logDir, `start-${label}-${(starts += 1)}.log`));
  if (tool === null) {
    report.status = 'no-build';
    return report;
  }
  if (branchExists(repoPath, branch)) throw new SecurityFixError(`branch ${branch} already exists; delete it or pass --branch.`);
  const preexisting = untracked(repoPath);
  const from = `${currentBranch(repoPath)} ${head(repoPath).slice(0, 10)}`;
  git(repoPath, ['switch', '-q', '-c', branch]);
  log(`security: fixing on branch ${branch} (from ${from}); ${fixes.length} fix(es) to try, ${decisions.length} decision(s) for you`);

  const logDir = join(gitDir(repoPath), 'upgradepilot-security', new Date().toISOString().replace(/[:.]/g, '-'));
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
    if (start !== undefined) {
      const baselineStart = await boots('baseline');
      report.startup = baselineStart.ok
        ? { checked: true, note: `Every kept fix was also started with \`${start.command}\`, and ${start.url} answered.` }
        : { checked: false, note: `Start-up could not be checked: the application does not start before any fix either (${baselineStart.reason}).` };
      log(`security: baseline start-up ${baselineStart.ok ? 'answers' : `fails (${baselineStart.reason}); not checked for fixes`}`);
    }

    // All at once, then halves of whatever breaks: n fixes cost about log n builds when most are fine.
    let lastGood = head(repoPath);
    const trySet = async (set: Fix[]): Promise<void> => {
      const appliedHere = set.filter((fix) => fix.apply(repoPath));
      for (const fix of set.filter((f) => !appliedHere.includes(f))) report.rejected.push({ fix, reason: 'no longer applies' });
      if (appliedHere.length === 0) return;
      const after = await build('fix');
      const verdict = judge(baseline.tests, after.log.success, after.tests);
      // Green is not enough: a fix that drags another library across a major (slf4j-api 1.7 → 2.0
      // under Logback 1.2) breaks the application at start, where tests rarely look.
      const versions = verdict === null && options.resolved ? options.resolved(repoPath) : null;
      const dragged = verdict === null && before !== null && versions !== null ? sideEffects(before, versions, appliedHere) : [];
      // And the application must still start, when the project said how.
      const startFailure = verdict === null && dragged.length === 0 && report.startup.checked ? await boots('fix') : null;
      if (startFailure !== null && !startFailure.ok) {
        resetTo(repoPath, lastGood, preexisting);
        if (appliedHere.length === 1) {
          const reason = `the application no longer starts (${startFailure.reason})`;
          report.rejected.push({ fix: appliedHere[0]!, reason });
          log(`security: rejected ${appliedHere[0]!.description} (${reason})`);
          return;
        }
        const half = Math.ceil(appliedHere.length / 2);
        await trySet(appliedHere.slice(0, half));
        await trySet(appliedHere.slice(half));
        return;
      }
      if (verdict === null && dragged.length > 0) {
        resetTo(repoPath, lastGood, preexisting);
        if (appliedHere.length === 1) {
          const reason = `it also moves ${dragged.slice(0, 3).join(', ')}${dragged.length > 3 ? ` and ${dragged.length - 3} more` : ''}, which can break the application at start`;
          report.rejected.push({ fix: appliedHere[0]!, reason });
          log(`security: rejected ${appliedHere[0]!.description} (${reason})`);
          return;
        }
        const half = Math.ceil(appliedHere.length / 2);
        await trySet(appliedHere.slice(0, half));
        await trySet(appliedHere.slice(half));
        return;
      }
      if (verdict === null) {
        // A pin something overrode builds green and fixes nothing: drop it, and say so.
        const behind = (fix: Fix) =>
          fix.expect?.names.find((name) => {
            const now = versions?.get(name);
            return now === undefined || compareVersions(now, fix.expect!.atLeast) < 0;
          });
        const ineffective = appliedHere.filter((fix) => behind(fix) !== undefined);
        for (const fix of ineffective) {
          const name = behind(fix)!;
          report.rejected.push({
            fix,
            reason:
              versions === null
                ? 'the resolved version could not be checked'
                : versions.has(name)
                  ? `the build still resolves ${name} ${versions.get(name)}: something overrides the pin`
                  : `${name} is not on the resolved classpath after the build, so the pin could not be confirmed`,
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

/**
 * Artifacts the fixes did not name whose major version changed: what a pin or
 * bump dragged along through dependency resolution.
 */
export function sideEffects(before: Map<string, string>, after: Map<string, string>, fixes: Fix[]): string[] {
  const named = new Set(fixes.flatMap((fix) => [...(fix.expect?.names ?? []), ...(fix.id.startsWith('dep:') ? [fix.id.slice(4)] : [])]));
  const major = (version: string) => version.split(/[.-]/)[0];
  const moved: string[] = [];
  for (const [name, was] of before) {
    const now = after.get(name);
    if (now === undefined || named.has(name) || major(now) === major(was)) continue;
    moved.push(`${name} ${was} → ${now}`);
  }
  return moved.sort();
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

/**
 * Libraries whose minor releases change behaviour a test suite rarely
 * covers (security rules, auto-configuration): moving their line is an
 * upgrade, not a pin.
 */
const MINOR_IS_UPGRADE = new Set(['org.springframework.boot', 'org.springframework.security']);

/** Bump a direct dependency where the build file declares it; false when it is not declared there. */
function bumpDirect(root: string, tool: BuildTool, group: string, artifact: string, from: string, to: string): boolean {
  const at = (file: string) => {
    try {
      return readFileSync(join(root, file), 'utf8');
    } catch {
      return null;
    }
  };
  if (tool.kind === 'gradle') {
    const edited = bumpGradle(at(tool.facts.buildFile) ?? '', at('gradle.properties'), group, artifact, from, to);
    if (edited === null) return false;
    writeFileSync(join(root, tool.facts.buildFile), edited.script);
    if (edited.properties !== null) writeFileSync(join(root, 'gradle.properties'), edited.properties);
    return true;
  }
  const edited = bumpMaven(at('pom.xml') ?? '', group, artifact, from, to);
  if (edited === null) return false;
  writeFileSync(join(root, 'pom.xml'), edited);
  return true;
}

/**
 * `resolved` is the build's resolved classpath before any fix (name →
 * version), or null when it could not be read. It defines a release family:
 * the artifacts of one group at one version (Netty's modules, Jackson's,
 * Spring's). A family moves together or not at all, because modules of one
 * library at different versions break at run time, which tests rarely catch.
 */
export function plan(repoPath: string, view: SecurityView, tool: BuildTool | null, resolved: Map<string, string> | null = null): Planned {
  const fixes: Fix[] = [];
  const decisions: Decision[] = [];
  const read = (file: string) => {
    try {
      return readFileSync(join(repoPath, file), 'utf8');
    } catch {
      return null;
    }
  };

  interface Candidate {
    dep: SecurityView['dependencies'][number];
    coordinates: string;
    group: string;
    artifact: string;
    version: string;
    to: string;
    editable: boolean;
  }
  const families = new Map<string, Candidate[]>();
  const rest: SecurityView['dependencies'] = [];
  for (const dep of view.dependencies) {
    const [coordinates = '', version = ''] = dep.title.replace(/ \(development only\)/, '').split(/:\s/)[0]!.split(' ');
    const [group, artifact] = coordinates.split(':') as [string, string];
    const to = dep.fixVersion;
    if (!coordinates.includes(':') || tool === null || dep.disposition !== 'fixable' || to === null) {
      rest.push(dep);
      continue;
    }
    const editable =
      dep.direct &&
      (tool.kind === 'gradle'
        ? bumpGradle(read(tool.facts.buildFile) ?? '', read('gradle.properties'), group, artifact, version, to) !== null
        : bumpMaven(read('pom.xml') ?? '', group, artifact, version, to) !== null);
    // A direct dependency whose version a BOM manages is pinned like a transitive one; the
    // resolved classpath shows whether the pin won.
    const key = `${group}@${line(version)}`;
    families.set(key, [...(families.get(key) ?? []), { dep, coordinates, group, artifact, version, to, editable }]);
  }

  for (const [key, vulnerable] of families) {
    const { group } = vulnerable[0]!;
    const to = vulnerable.map((candidate) => candidate.to).sort(compareVersions).at(-1)!;
    // Every artifact of the family on the classpath moves, vulnerable or not.
    const members = new Map<string, Candidate | null>(vulnerable.map((candidate) => [candidate.artifact, candidate]));
    const from = new Map(vulnerable.map((candidate) => [candidate.artifact, candidate.version]));
    for (const [name, at] of resolved ?? []) {
      const [memberGroup, memberArtifact] = name.split(':') as [string, string];
      if (memberGroup !== group || line(at) !== line(vulnerable[0]!.version) || members.has(memberArtifact)) continue;
      if (compareVersions(at, to) >= 0) continue; // already there
      members.set(memberArtifact, null);
      from.set(memberArtifact, at);
    }
    const baselineVersions = [...new Set(from.values())].sort(compareVersions);
    const version = baselineVersions.join('/');
    const artifacts = [...members.keys()].sort();
    const advisories = [...new Set(vulnerable.flatMap((candidate) => candidate.dep.advisories.map((a) => a.id)))];
    const minorMoves = line(vulnerable[0]!.version) !== line(to);
    if (MINOR_IS_UPGRADE.has(group) && minorMoves) {
      decisions.push({
        group: key,
        title: `${group} ${version} → ${to} (${artifacts.length} module(s)): ${advisories.slice(0, 3).join(', ')}${advisories.length > 3 ? ` and ${advisories.length - 3} more` : ''}`,
        why: `${vulnerable.length} module(s) of ${group} ${version} have known vulnerabilities; the fix is in ${to}, a new minor line.`,
        steps:
          group === 'org.springframework.boot'
            ? `Moving Spring Boot's own modules is a Spring Boot upgrade. Upgrade Boot (\`upgradepilot upgrade plan\` shows what it takes) rather than pinning its modules.`
            : `A new minor line of ${group} can change defaults that decide who can access what, and tests rarely cover that. Upgrade all of ${artifacts.join(', ')} together to ${to}, read the release notes for changed defaults, and test sign-in and access rules by hand.`,
      });
      continue;
    }
    const label = artifacts.length === 1 ? `${group}:${artifacts[0]}` : `${group} (${artifacts.length} modules: ${artifacts.slice(0, 4).join(', ')}${artifacts.length > 4 ? ', …' : ''})`;
    const because = advisories.slice(0, 2).join(', ');
    const pinned = artifacts.filter((artifact) => !members.get(artifact)?.editable);
    fixes.push({
      id: artifacts.length === 1 && members.get(artifacts[0]!)?.editable ? `dep:${group}:${artifacts[0]}` : artifacts.length === 1 ? `pin:${group}:${artifacts[0]}` : `family:${key}`,
      description:
        pinned.length === 0
          ? `upgrade ${label} ${version} → ${to} (${advisories.slice(0, 3).join(', ')})`
          : `${artifacts.length === 1 ? 'pin transitive' : 'move'} ${label} ${version} → ${to} (${advisories.slice(0, 3).join(', ')})`,
      ...(pinned.length > 0 ? { expect: { names: pinned.map((artifact) => `${group}:${artifact}`), atLeast: to } } : {}),
      apply: (root) => {
        let changed = false;
        for (const artifact of artifacts) {
          const member = members.get(artifact);
          if (member?.editable) {
            changed = bumpDirect(root, tool!, group, artifact, member.version, to) || changed;
            continue;
          }
          const file = tool!.kind === 'gradle' ? tool!.facts.buildFile : 'pom.xml';
          changed =
            edit(root, file, (text) =>
              tool!.kind === 'gradle' ? addGradleConstraint(text, group, artifact, to, because, tool!.facts.kotlinDsl) : addMavenManaged(text, group, artifact, to),
            ) || changed;
        }
        return changed;
      },
    });
  }

  for (const dep of rest) {
    const to = dep.fixVersion;
    const [coordinates = '', version = ''] = dep.title.replace(/ \(development only\)/, '').split(/:\s/)[0]!.split(' ');
    const group = coordinates.includes(':') ? `${coordinates.split(':')[0]}@${line(version)}` : `${coordinates}@${version.split('.')[0]}`;
    decisions.push({
      group,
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

/** `5.2.7.RELEASE` → `5.2`: a library's release line. */
function line(version: string): string {
  return version.split('.').slice(0, 2).join('.');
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

/**
 * One entry per library line: twenty Spring modules with the same answer are
 * one decision, not twenty. The individual findings stay listed under it.
 */
export function groupDecisions(decisions: Decision[]): Decision[] {
  const byGroup = new Map<string, Decision[]>();
  for (const decision of decisions) {
    const key = decision.group ?? `title:${decision.title}`;
    byGroup.set(key, [...(byGroup.get(key) ?? []), decision]);
  }
  return [...byGroup.entries()].map(([key, members]) => {
    if (members.length === 1) return members[0]!;
    const label = key.replace(/@/, ' ');
    const steps = [...new Set(members.map((member) => member.steps))];
    return {
      group: key,
      title: `${label}: ${members.length} findings`,
      why: members.map((member) => `- ${member.title}`).join('\n'),
      steps: steps.length === 1 ? steps[0]! : steps.map((step) => `\n- ${step}`).join(''),
    };
  });
}

function render(report: FixReport): string {
  const lines = [
    '# Security fixes',
    '',
    `Branch \`${report.branch}\`. ${report.builds} build(s). Every fix below was kept only because the project still built and ` +
      `all ${report.baselineTests} test(s) that passed before still passed.`,
    '',
    report.startup.note,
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
    ...groupDecisions(report.decisions).flatMap((decision) => [`### ${decision.title}`, '', decision.why, '', `**Steps:** ${decision.steps}`, '']),
    '---',
    '',
    'Generated by `upgradepilot security --fix`. Secret values are never written here.',
    '',
  ];
  return lines.join('\n');
}
