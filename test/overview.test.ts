import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { buildOverview } from '../src/analysis/overview.js';
import { runInit } from '../src/commands/init.js';
import { openDatabase, type Db } from '../src/db/database.js';
import { createRun } from '../src/db/run.js';
import { setQuiet } from '../src/log.js';
import { overviewSection } from '../src/present/overview-html.js';

setQuiet(true);

let repo: string;
let db: Db;
let runId: number;

beforeEach(() => {
  repo = mkdtempSync(join(tmpdir(), 'upgradepilot-overview-'));
  writeFileSync(
    join(repo, 'pom.xml'),
    '<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>2.2.5.RELEASE</version></parent></project>',
  );
  const cwd = mkdtempSync(join(tmpdir(), 'upgradepilot-overview-cwd-'));
  runInit({ repo, cwd });
  db = openDatabase(join(cwd, '.upgradepilot', `${basename(repo)}.db`), { mustExist: true });
  runId = createRun(db, repo).id;
});

afterEach(() => {
  if (db.open) db.close();
});

function commit(sha: string, author: string, daysAgo: number): void {
  db.prepare(
    `INSERT INTO git_commit (run_id, sha, author_name, author_email, authored_at, subject, is_merge) VALUES (?, ?, ?, ?, ?, 's', 0)`,
  ).run(runId, sha, author, `${author}@example.invalid`, new Date(Date.now() - daysAgo * 86400000).toISOString());
}

describe('the overview', () => {
  it('leads with an out-of-support framework, citing the build file and the dated lifecycle', () => {
    const overview = buildOverview(db, runId, repo, '2026-12-23', 3);
    expect(overview.verdict.join(' ')).toContain('Spring Boot 2.2 no longer receives security fixes.');
    const [stack] = overview.risks;
    expect(stack).toMatchObject({ id: 'stack-spring-boot', level: 'high', title: 'Spring Boot 2.2 is out of support' });
    expect(stack!.evidence).toContain('pom.xml (parent spring-boot-starter-parent) declares 2.2.5.RELEASE');
    expect(stack!.evidence.some((line) => line.startsWith('Lifecycle: endoflife.date, retrieved'))).toBe(true);
    expect(overview.readiness[0]).toMatchObject({ product: 'Spring Boot', from: '2.2.5.RELEASE', to: '4.2' });
  });

  it('names a single active maintainer as a risk, and only then', () => {
    commit('a', 'ada', 10);
    commit('b', 'ada', 20);
    expect(buildOverview(db, runId, repo, '2026-12-23', 3).risks.map((risk) => risk.title)).toContain(
      'One person made every commit in the last 6 months',
    );
    commit('c', 'grace', 5);
    expect(buildOverview(db, runId, repo, '2026-12-23', 3).risks.map((risk) => risk.id)).not.toContain('key-person');
  });

  it('puts committed production credentials first, with masked evidence and the rotate-first advice', () => {
    db.prepare(
      `INSERT INTO finding (run_id, rule, title, detail, severity) VALUES (?, 'security', ?, ?, 'high')`,
    ).run(
      runId,
      'A cloud or platform credential is committed (config/application-prod.yml)',
      'rule: secret-cloud-key\ncategory: secret\ndisposition: decision\nwhy: w\nfix: f\nat config/application-prod.yml:12: accessKey: AKIA… (20 characters)',
    );
    const [first] = buildOverview(db, runId, repo, '2026-12-23', 3).risks;
    expect(first).toMatchObject({ id: 'secrets', level: 'high', see: 'security' });
    expect(first!.evidence[0]).toBe('config/application-prod.yml:12: accessKey: AKIA… (20 characters) — a cloud or platform credential is committed');
    expect(first!.action).toMatch(/^Rotate each credential/);
  });

  it('renders as a page of plain statements, with no risk invented when there is no evidence', () => {
    writeFileSync(
      join(repo, 'pom.xml'),
      '<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.5.6</version></parent></project>',
    );
    const overview = buildOverview(db, runId, repo, '2026-01-01', 3);
    expect(overview.risks).toEqual([]);
    expect(overviewSection(overview)).toContain('No risk crossed the bar to be shown here.');
  });
});
