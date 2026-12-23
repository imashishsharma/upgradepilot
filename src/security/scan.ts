/**
 * The security scan: rules over the tracked source and configuration, and
 * known vulnerabilities in the exact dependency versions — written to the
 * fact store as findings, each citing file and line (ADR-0049).
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';

import type { Db } from '../db/database.js';
import { listTrackedFiles } from '../history/git-log.js';
import { resolveClasspath } from '../toolchain/classpath.js';
import { mavenDependencies, npmDependencies, type Dependency } from './deps.js';
import { lookUp, type Fetch, type VulnerableDependency } from './osv.js';
import { RULES, scanText, type SecurityHit, type Severity } from './rules.js';

export const CODE_RULE = 'security';
export const DEPENDENCY_RULE = 'vulnerable-dependency';

export interface SecurityScanOptions {
  db: Db;
  runId: number;
  repoPath: string;
  /** No network: skip the vulnerability lookup. */
  offline: boolean;
  fetcher?: Fetch;
  /** Resolved classpath file, when the caller has one; otherwise it is resolved here. */
  classpathFile?: string | null;
  /** One line per step, for the user. */
  log?: (message: string) => void;
}

export interface SecurityScanResult {
  filesRead: number;
  hits: SecurityHit[];
  dependencies: number;
  /** Null when the lookup did not run (offline, or it failed). */
  vulnerable: VulnerableDependency[] | null;
  lookupError: string | null;
  findings: number;
}

const SKIP = /(^|\/)(node_modules|dist|build|target|out|coverage|\.git|\.idea|vendor|bower_components)\//;
const TEXT = /\.(java|kt|ts|tsx|js|jsx|ya?ml|properties|json|xml|env|sh|py|go|rb|cs)$|\.env(\.[\w-]+)?$/;

export async function runSecurityScan(options: SecurityScanOptions): Promise<SecurityScanResult> {
  const { db, runId, repoPath } = options;
  const log = options.log ?? (() => {});

  // Test code and fixtures hold fake secrets on purpose.
  const testFiles = new Set(
    (db.prepare(`SELECT path FROM file_role WHERE run_id = ? AND role IN ('test', 'generated')`).all(runId) as Array<{ path: string }>).map(
      (row) => row.path,
    ),
  );
  const files = listTrackedFiles(repoPath).filter(
    (path) => TEXT.test(path) && !SKIP.test(path) && !testFiles.has(path) && !/(^|\/)src\/test\//.test(path) && !/\.min\.js$/.test(path),
  );
  const hits: SecurityHit[] = [];
  let filesRead = 0;
  for (const path of files) {
    const full = join(repoPath, path);
    try {
      if (statSync(full).size > 1_000_000) continue;
      hits.push(...scanText(path, readFileSync(full, 'utf8')));
      filesRead += 1;
    } catch {
      // unreadable: skipped
    }
  }

  // The inventory exists for the lookup; offline, resolving a classpath (a
  // Gradle or Maven run) would cost time for nothing.
  const dependencies = options.offline ? [] : inventory(repoPath, options.classpathFile, log);
  let vulnerable: VulnerableDependency[] | null = null;
  let lookupError: string | null = null;
  if (options.offline) {
    log('security: --offline, so known vulnerabilities were not looked up');
  } else if (dependencies.length > 0) {
    log(
      `security: asking ${'api.osv.dev'} about ${dependencies.length} dependencies (package names and versions only; --offline to skip)`,
    );
    try {
      vulnerable = await lookUp(dependencies, options.fetcher);
    } catch (error) {
      lookupError = error instanceof Error ? error.message : String(error);
      log(`security: the vulnerability lookup failed (${lookupError}); code rules are unaffected`);
    }
  }

  const buildFile = ['build.gradle.kts', 'build.gradle', 'pom.xml'].find((file) => existsSync(join(repoPath, file))) ?? null;
  const findings = writeFindings(db, runId, hits, vulnerable, buildFile);
  return { filesRead, hits, dependencies: dependencies.length, vulnerable, lookupError, findings };
}

function inventory(repoPath: string, classpathFile: string | null | undefined, log: (message: string) => void): Dependency[] {
  const deps: Dependency[] = [];
  const buildFiles = ['pom.xml', 'build.gradle', 'build.gradle.kts', 'gradle.properties', 'gradle/libs.versions.toml'].filter((file) =>
    existsSync(join(repoPath, file)),
  );
  if (buildFiles.some((file) => file !== 'gradle.properties')) {
    let file = classpathFile ?? null;
    if (file === undefined || file === null) {
      const resolved = resolveClasspath({ repoPath, javaHome: null, env: process.env, scope: 'runtime' });
      file = resolved.file;
      if (file === null) log(`security: Java dependencies not read (${resolved.statement})`);
    }
    if (file) deps.push(...mavenDependencies(repoPath, file, buildFiles));
  }
  for (const dir of lockfileDirs(repoPath)) deps.push(...npmDependencies(repoPath, dir));
  return deps;
}

function lockfileDirs(repoPath: string): string[] {
  return listTrackedFiles(repoPath)
    .filter((path) => /(^|\/)(package-lock\.json|yarn\.lock)$/.test(path) && !SKIP.test(path) && path.split('/').length <= 4)
    .map((path) => (path.includes('/') ? path.slice(0, path.lastIndexOf('/')) : '.'))
    .filter((dir, i, all) => all.indexOf(dir) === i);
}

const SEVERITY_ORDER: Record<Severity, number> = { high: 3, medium: 2, low: 1 };

function writeFindings(
  db: Db,
  runId: number,
  hits: SecurityHit[],
  vulnerable: VulnerableDependency[] | null,
  buildFile: string | null,
): number {
  let written = 0;
  db.transaction(() => {
    db.prepare(`DELETE FROM finding WHERE run_id = ? AND rule IN (?, ?)`).run(runId, CODE_RULE, DEPENDENCY_RULE);
    const insertFinding = db.prepare(
      `INSERT INTO finding (run_id, rule, title, detail, severity, authored_by) VALUES (?, ?, ?, ?, ?, 'algorithm')`,
    );
    const fileId = (path: string): number => {
      // A config file no extractor reads still needs an identity to be cited.
      db.prepare(`INSERT OR IGNORE INTO source_file (run_id, path, language) VALUES (?, ?, 'config')`).run(runId, path);
      return (db.prepare(`SELECT id FROM source_file WHERE run_id = ? AND path = ?`).get(runId, path) as { id: number }).id;
    };
    const cite = db.prepare(`INSERT INTO citation (finding_id, kind, file_id, line) VALUES (?, 'file', ?, ?)`);

    // One finding per rule per file: the lines are its evidence.
    const groups = new Map<string, SecurityHit[]>();
    for (const hit of hits) {
      const key = `${hit.rule.id}\0${hit.path}`;
      groups.set(key, [...(groups.get(key) ?? []), hit]);
    }
    for (const group of groups.values()) {
      const first = group[0]!;
      const severity = group.reduce<Severity>((worst, hit) => (SEVERITY_ORDER[hit.severity] > SEVERITY_ORDER[worst] ? hit.severity : worst), 'low');
      const detail = [
        `rule: ${first.rule.id}`,
        `category: ${first.rule.category}`,
        `disposition: ${first.rule.disposition}`,
        `why: ${first.rule.why}`,
        `fix: ${first.rule.fix}`,
        ...group.map((hit) => `at ${hit.path}:${hit.line}: ${hit.excerpt}`),
      ].join('\n');
      const id = Number(insertFinding.run(runId, CODE_RULE, `${first.rule.title} (${first.path})`, detail, severity).lastInsertRowid);
      const file = fileId(first.path);
      for (const hit of group) cite.run(id, file, hit.line);
      written += 1;
    }

    for (const entry of vulnerable ?? []) {
      const worst = entry.vulnerabilities.reduce(
        (level, vuln) => Math.max(level, { critical: 4, high: 3, medium: 2, low: 1, unknown: 2 }[vuln.severity]),
        0,
      );
      // Build and test tooling never runs in production: a ceiling of medium.
      const dev = entry.dependency.developmentOnly === true;
      const severity: Severity = worst >= 3 && !dev ? 'high' : worst >= 2 ? 'medium' : 'low';
      const names = entry.vulnerabilities.map((vuln) => vuln.aliases.find((alias) => alias.startsWith('CVE-')) ?? vuln.id);
      const detail = [
        `rule: ${DEPENDENCY_RULE}`,
        `category: dependency`,
        `disposition: ${entry.fixVersion !== null && entry.sameMajor ? 'fixable' : 'decision'}`,
        `why: ${entry.dependency.name} ${entry.dependency.version} has ${entry.vulnerabilities.length} known vulnerabilit${
          entry.vulnerabilities.length === 1 ? 'y' : 'ies'
        } (OSV).`,
        `fix: ${
          entry.fixVersion === null
            ? 'No single release fixes every one of them yet; check each advisory for a workaround.'
            : `Upgrade to ${entry.fixVersion}${entry.sameMajor ? ' (same major version)' : ' (a new major version: check its migration notes)'}${
                entry.dependency.direct ? '' : '; it is a transitive dependency, so pin it with a constraint or upgrade what brings it in'
              }.`
        }`,
        `direct: ${entry.dependency.direct}`,
        `version: ${entry.dependency.version}`,
        ...(entry.fixVersion ? [`fixVersion: ${entry.fixVersion}`] : []),
        ...entry.vulnerabilities.map((vuln) => `advisory: ${vuln.id} ${vuln.severity} ${vuln.url} ${vuln.summary}`),
      ].join('\n');
      const id = Number(
        insertFinding.run(
          runId,
          DEPENDENCY_RULE,
          `${entry.dependency.name} ${entry.dependency.version}${dev ? ' (development only)' : ''}: ${names.slice(0, 3).join(', ')}${names.length > 3 ? ` and ${names.length - 3} more` : ''}`,
          detail,
          severity,
        ).lastInsertRowid,
      );
      // Cited at the file that fixes the version: the lockfile, or the build file for a resolved classpath.
      const pinnedIn = entry.dependency.source === 'resolved classpath' ? buildFile : entry.dependency.source;
      if (pinnedIn !== null) cite.run(id, fileId(pinnedIn), null);
      written += 1;
    }
  })();
  return written;
}

export const SECURITY_RULE_COUNT = RULES.length;
