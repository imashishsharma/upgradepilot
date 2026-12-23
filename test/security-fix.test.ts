import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { runInit } from '../src/commands/init.js';
import { openDatabase, type Db } from '../src/db/database.js';
import { createRun } from '../src/db/run.js';
import { setQuiet } from '../src/log.js';
import type { SecurityView, VulnerableDependencyView } from '../src/analysis/security-view.js';
import { FIX_REPORT, groupDecisions, plan, runSecurityFix } from '../src/security/fix.js';
import { detectBuildTool } from '../src/upgrade/build-tool.js';
import type { Maven } from '../src/upgrade/maven.js';

setQuiet(true);

function gitIn(repo: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], {
    cwd: repo,
    encoding: 'utf8',
  });
}

let repo: string;
let db: Db;
let runId: number;

beforeEach(() => {
  // Git identity for the commits the fixer makes.
  process.env['GIT_AUTHOR_NAME'] = 'T';
  process.env['GIT_AUTHOR_EMAIL'] = 't@example.invalid';
  process.env['GIT_COMMITTER_NAME'] = 'T';
  process.env['GIT_COMMITTER_EMAIL'] = 't@example.invalid';
  repo = mkdtempSync(join(tmpdir(), 'upgradepilot-secfix-'));
  gitIn(repo, ['init', '-q', '-b', 'main']);
  const files: Record<string, string> = {
    'build.gradle': "plugins {\n    id 'org.springframework.boot' version '3.4.1'\n}\ndependencies {\n    implementation 'org.yaml:snakeyaml:1.25'\n    implementation 'com.acme:widgets:2.0.0'\n}\n",
    'src/main/resources/config/application-prod.yml': 'server:\n  error:\n    include-stacktrace: always\n',
  };
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), text);
  }
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-q', '-m', 'initial']);
  const cwd = mkdtempSync(join(tmpdir(), 'upgradepilot-secfix-cwd-'));
  runInit({ repo, cwd });
  db = openDatabase(join(cwd, '.upgradepilot', `${basename(repo)}.db`), { mustExist: true });
  runId = createRun(db, repo).id;
  const finding = db.prepare(`INSERT INTO finding (run_id, rule, title, detail, severity) VALUES (?, ?, ?, ?, ?)`);
  finding.run(runId, 'vulnerable-dependency', 'org.yaml:snakeyaml 1.25: CVE-2022-1471', 'disposition: fixable\nwhy: w\nfix: f\ndirect: true\nversion: 1.25\nfixVersion: 1.33\nadvisory: GHSA-mjmj high https://osv.dev/vulnerability/GHSA-mjmj s', 'high');
  finding.run(runId, 'vulnerable-dependency', 'com.acme:widgets 2.0.0: CVE-2099-1', 'disposition: fixable\nwhy: w\nfix: f\ndirect: true\nversion: 2.0.0\nfixVersion: 2.0.9\nadvisory: GHSA-acme high https://osv.dev/vulnerability/GHSA-acme s', 'high');
  finding.run(runId, 'vulnerable-dependency', 'org.yaml:snakeyaml-engine 2.1: CVE-2099-2', 'disposition: fixable\nwhy: w\nfix: f\ndirect: false\nversion: 2.1\nfixVersion: 2.3\nadvisory: GHSA-eng high https://osv.dev/vulnerability/GHSA-eng s', 'high');
  finding.run(runId, 'vulnerable-dependency', 'com.acme:managed 1.0: CVE-2099-3', 'disposition: fixable\nwhy: w\nfix: f\ndirect: false\nversion: 1.0\nfixVersion: 1.4\nadvisory: GHSA-man high https://osv.dev/vulnerability/GHSA-man s', 'high');
  finding.run(runId, 'security', 'Error responses include stack traces (src/main/resources/config/application-prod.yml)', 'rule: config-stacktrace\ncategory: config\ndisposition: fixable\nwhy: w\nfix: f\nat src/main/resources/config/application-prod.yml:3: include-stacktrace: always', 'medium');
  finding.run(runId, 'security', 'A private key is committed (key.pem)', 'rule: secret-private-key\ncategory: secret\ndisposition: decision\nwhy: anyone holds it\nfix: rotate it\nat key.pem:1: -----BEGIN PRIVATE KEY-----', 'high');
});

afterEach(() => {
  if (db.open) db.close();
});

/** A build that passes, except that widgets 2.0.9 breaks a test. */
const build: Maven = async (_args, label) => {
  const script = readFileSync(join(repo, 'build.gradle'), 'utf8');
  const broken = script.includes('com.acme:widgets:2.0.9');
  mkdirSync(join(repo, 'build', 'test-results', 'test'), { recursive: true });
  writeFileSync(
    join(repo, 'build', 'test-results', 'test', 'TEST-a.AppTest.xml'),
    `<testsuite><testcase name="boots" classname="a.AppTest"/><testcase name="widgets" classname="a.AppTest">${broken ? '<failure message="boom"/>' : ''}</testcase></testsuite>`,
  );
  const log = broken ? '> Task :test FAILED\n1 test completed, 1 failed\n\n* What went wrong:\nExecution failed for task \':test\'.\n> There were failing tests.\n\nBUILD FAILED\n' : 'BUILD SUCCESSFUL\n';
  return { exitCode: broken ? 1 : 0, timedOut: false, logPath: join(repo, '..', `${label}.log`), log, seconds: 1 };
};

describe('security --fix', () => {
  it('keeps the fixes the tests agree with, finds the one that breaks a test, and hands the rest back', async () => {
    // The build resolves the pinned snakeyaml-engine, but a BOM keeps com.acme:managed at 1.0.
    const resolved = () =>
      new Map([
        ['org.yaml:snakeyaml-engine', readFileSync(join(repo, 'build.gradle'), 'utf8').includes('snakeyaml-engine:2.3') ? '2.3' : '2.1'],
        ['com.acme:managed', '1.0'],
      ]);
    const report = await runSecurityFix({ db, runId, repoPath: repo, maven: () => build, resolved });

    expect(report.status).toBe('fixed');
    expect(report.applied.map((entry) => entry.fix.id).sort()).toEqual([
      'dep:org.yaml:snakeyaml',
      'pin:org.yaml:snakeyaml-engine',
      'stacktrace:src/main/resources/config/application-prod.yml',
    ]);
    expect(report.rejected.map((entry) => [entry.fix.id, entry.reason]).sort()).toEqual([
      ['dep:com.acme:widgets', '1 passing test(s) now fail (a.AppTest#widgets)'],
      ['pin:com.acme:managed', 'the build still resolves com.acme:managed 1.0: something overrides the pin'],
    ]);
    expect(readFileSync(join(repo, 'build.gradle'), 'utf8')).toContain("implementation('org.yaml:snakeyaml-engine:2.3')");
    expect(readFileSync(join(repo, 'build.gradle'), 'utf8')).not.toContain('com.acme:managed:1.4');
    expect(report.decisions.map((decision) => decision.title)).toEqual(['A private key is committed (key.pem)']);

    expect(readFileSync(join(repo, 'build.gradle'), 'utf8')).toContain("'org.yaml:snakeyaml:1.33'");
    expect(readFileSync(join(repo, 'build.gradle'), 'utf8')).toContain("'com.acme:widgets:2.0.0'");
    expect(readFileSync(join(repo, 'src/main/resources/config/application-prod.yml'), 'utf8')).toContain('include-stacktrace: never');
    expect(gitIn(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('upgradepilot/security-fixes');
    expect(readFileSync(join(repo, FIX_REPORT), 'utf8')).toContain('## Needs your decision');
    expect(gitIn(repo, ['log', '--format=%s', 'main..HEAD'])).toContain('security: upgrade org.yaml:snakeyaml 1.25 → 1.33');
  });
});

describe('security --fix: what a green build does not show', () => {
  it('rejects a fix that drags another library across a major, and keeps the rest', async () => {
    const script = () => readFileSync(join(repo, 'build.gradle'), 'utf8');
    const resolved = () =>
      new Map([
        // snakeyaml 1.33 here pulls slf4j-api 2.0 through resolution: Logback 1.2 would no longer bind.
        ['org.slf4j:slf4j-api', script().includes('org.yaml:snakeyaml:1.33') ? '2.0.17' : '1.7.30'],
        ['org.yaml:snakeyaml-engine', script().includes('snakeyaml-engine:2.3') ? '2.3' : '2.1'],
        ['com.acme:managed', '1.4'],
      ]);
    const report = await runSecurityFix({ db, runId, repoPath: repo, maven: () => build, resolved });
    expect(report.rejected.map((entry) => [entry.fix.id, entry.reason])).toContainEqual([
      'dep:org.yaml:snakeyaml',
      'it also moves org.slf4j:slf4j-api 1.7.30 → 2.0.17, which can break the application at start',
    ]);
    expect(report.applied.map((entry) => entry.fix.id)).toContain('pin:org.yaml:snakeyaml-engine');
    expect(script()).not.toContain('org.yaml:snakeyaml:1.33');
  });
});

describe('security --fix: start-up', () => {
  it('keeps a fix only if the application still starts, and says start-up was checked', async () => {
    const script = () => readFileSync(join(repo, 'build.gradle'), 'utf8');
    const resolved = () =>
      new Map([
        ['org.yaml:snakeyaml-engine', script().includes('snakeyaml-engine:2.3') ? '2.3' : '2.1'],
        ['com.acme:managed', '1.4'],
      ]);
    const report = await runSecurityFix({
      db,
      runId,
      repoPath: repo,
      maven: () => build,
      resolved,
      start: { command: './run', url: 'http://localhost:8080/health', timeoutMs: 1000 },
      // The pinned engine stops the application at start; nothing else does.
      startsUp: async () =>
        script().includes('snakeyaml-engine:2.3') ? { ok: false, reason: 'the start command exited (status 1)', seconds: 1 } : { ok: true, reason: 'answered 200', seconds: 1 },
    });
    expect(report.startup.checked).toBe(true);
    expect(report.rejected.map((entry) => [entry.fix.id, entry.reason])).toContainEqual([
      'pin:org.yaml:snakeyaml-engine',
      'the application no longer starts (the start command exited (status 1))',
    ]);
    expect(report.applied.map((entry) => entry.fix.id)).toContain('dep:org.yaml:snakeyaml');
    expect(readFileSync(join(repo, FIX_REPORT), 'utf8')).toContain('Every kept fix was also started with `./run`');
  });
});

describe('security --fix plan: release families', () => {
  const dep = (title: string, direct: boolean, fixVersion: string, id: string): VulnerableDependencyView => ({
    title,
    severity: 'high',
    disposition: 'fixable',
    why: 'w',
    fix: 'f',
    direct,
    fixVersion,
    advisories: [{ id, severity: 'high', url: `https://osv.dev/vulnerability/${id}`, summary: 's' }],
  });

  it('moves every module of a library together, to the highest fix any of them needs', () => {
    const view: SecurityView = {
      ran: true,
      issues: [],
      dependencies: [
        dep('io.netty:netty-codec 4.1.74.Final: CVE-1', false, '4.1.118.Final', 'GHSA-a'),
        dep('io.netty:netty-handler 4.1.74.Final: CVE-2', false, '4.1.137.Final', 'GHSA-b'),
      ],
    };
    const resolved = new Map([
      ['io.netty:netty-codec', '4.1.74.Final'],
      ['io.netty:netty-handler', '4.1.74.Final'],
      ['io.netty:netty-buffer', '4.1.74.Final'],
      // Another version of the group is another family.
      ['io.netty:netty-tcnative', '2.0.48.Final'],
    ]);
    const { fixes } = plan(repo, view, detectBuildTool(repo), resolved);
    expect(fixes.map((fix) => [fix.id, fix.expect])).toEqual([
      ['family:io.netty@4.1', { names: ['io.netty:netty-buffer', 'io.netty:netty-codec', 'io.netty:netty-handler'], atLeast: '4.1.137.Final' }],
    ]);
    expect(fixes[0]!.apply(repo)).toBe(true);
    const script = readFileSync(join(repo, 'build.gradle'), 'utf8');
    for (const artifact of ['netty-buffer', 'netty-codec', 'netty-handler']) expect(script).toContain(`io.netty:${artifact}:4.1.137.Final`);
    expect(script).not.toContain('netty-tcnative');
  });

  it('takes a release line as the family, so modules already at mixed patch versions end aligned', () => {
    const view: SecurityView = {
      ran: true,
      issues: [],
      dependencies: [dep('org.springframework:spring-core 5.2.7.RELEASE: CVE-6', false, '5.2.22.RELEASE', 'GHSA-f')],
    };
    const resolved = new Map([
      ['org.springframework:spring-core', '5.2.7.RELEASE'],
      ['org.springframework:spring-web', '5.2.4.RELEASE'],
      ['org.springframework:spring-jcl', '5.2.22.RELEASE'],
    ]);
    const { fixes } = plan(repo, view, detectBuildTool(repo), resolved);
    expect(fixes.map((fix) => [fix.id, fix.description, fix.expect?.names])).toEqual([
      [
        'family:org.springframework@5.2',
        'move org.springframework (2 modules: spring-core, spring-web) 5.2.4.RELEASE/5.2.7.RELEASE → 5.2.22.RELEASE (GHSA-f)',
        ['org.springframework:spring-core', 'org.springframework:spring-web'],
      ],
    ]);
  });

  it('shows the decisions about one library line as one', () => {
    expect(
      groupDecisions([
        { group: 'org.springframework.boot@2.2', title: 'org.springframework.boot:spring-boot 2.2.5.RELEASE: CVE-1', why: 'w', steps: 'Upgrade Boot.' },
        { group: 'org.springframework.boot@2.2', title: 'org.springframework.boot:spring-boot-autoconfigure 2.2.5.RELEASE: CVE-2', why: 'w', steps: 'Upgrade Boot.' },
        { title: 'A private key is committed (key.pem)', why: 'w', steps: 'Rotate it.' },
      ]),
    ).toEqual([
      {
        group: 'org.springframework.boot@2.2',
        title: 'org.springframework.boot 2.2: 2 findings',
        why: '- org.springframework.boot:spring-boot 2.2.5.RELEASE: CVE-1\n- org.springframework.boot:spring-boot-autoconfigure 2.2.5.RELEASE: CVE-2',
        steps: 'Upgrade Boot.',
      },
      { title: 'A private key is committed (key.pem)', why: 'w', steps: 'Rotate it.' },
    ]);
  });

  it('hands a new Spring Security or Spring Boot line back as a decision', () => {
    const view: SecurityView = {
      ran: true,
      issues: [],
      dependencies: [
        dep('org.springframework.security:spring-security-core 5.2.2.RELEASE: CVE-3', false, '5.7.14', 'GHSA-c'),
        dep('org.springframework.boot:spring-boot-actuator 2.2.5.RELEASE: CVE-4', false, '2.7.18', 'GHSA-d'),
        dep('org.springframework.security:spring-security-web 5.7.1: CVE-5', false, '5.7.14', 'GHSA-e'),
      ],
    };
    const { fixes, decisions } = plan(repo, view, detectBuildTool(repo), new Map());
    expect(fixes.map((fix) => fix.id)).toEqual(['pin:org.springframework.security:spring-security-web']);
    expect(decisions.map((decision) => decision.title)).toEqual([
      'org.springframework.security 5.2.2.RELEASE → 5.7.14 (1 module(s)): GHSA-c',
      'org.springframework.boot 2.2.5.RELEASE → 2.7.18 (1 module(s)): GHSA-d',
    ]);
  });
});
