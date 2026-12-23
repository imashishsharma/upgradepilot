/**
 * `upgradepilot security` — scan a repository for security problems (ADR-0049).
 *
 * Reads the fact store's latest run for file roles, scans the tracked source
 * and configuration, looks up known vulnerabilities in the exact dependency
 * versions (unless --offline), and records findings with citations. `report`
 * shows them; `--format json` prints them.
 */

import { loadConfig, type ConfigOverrides } from '../config.js';
import { assertSchemaCurrent, openDatabase, requireStore } from '../db/database.js';
import { latestRun } from '../db/run.js';
import { info, print } from '../log.js';
import { runSecurityScan, type SecurityScanResult } from '../security/scan.js';
import type { Fetch } from '../security/osv.js';
import { FIX_REPORT, runSecurityFix } from '../security/fix.js';
import { gradleJdkRange, resolveClasspath } from '../toolchain/classpath.js';
import { mavenDependencies } from '../security/deps.js';
import { compareVersions } from '../security/osv.js';
import { discoverJavaRuntimes, type JavaRuntime } from '../toolchain/java.js';
import { detectBuildTool } from '../upgrade/build-tool.js';
import { chooseJdks, createMaven, type Maven } from '../upgrade/maven.js';
import { javaMajor } from '../upgrade/pom.js';
import { dirname } from 'node:path';

/** What the build resolves now, from its classpath (offline: the build just downloaded it). */
function resolvedVersions(repoPath: string): Map<string, string> | null {
  const result = resolveClasspath({ repoPath, javaHome: null, env: process.env, scope: 'runtime' });
  if (result.file === null) return null;
  const versions = new Map<string, string>();
  for (const dep of mavenDependencies(repoPath, result.file, [])) {
    const seen = versions.get(dep.name);
    if (seen === undefined || compareVersions(dep.version, seen) > 0) versions.set(dep.name, dep.version);
  }
  return versions;
}

/** The build runner for fixes: the project's own build, on the JDK it declares. */
function fixRunner(repoPath: string, options: SecurityOptions): (logDir: string) => Maven {
  const tool = detectBuildTool(repoPath);
  const declared = javaMajor(tool?.facts.javaVersion ?? null);
  const runtimes = discoverJavaRuntimes();
  const range = tool?.kind === 'gradle' && tool.facts.gradleVersion ? gradleJdkRange(tool.facts.gradleVersion) : null;
  const jdk = chooseJdks(declared, declared ?? 17, runtimes, range).baseline;
  const home = (runtime: JavaRuntime) => runtime.home ?? dirname(dirname(runtime.javaBin));
  return (logDir) =>
    createMaven({
      repoPath,
      tool: tool?.kind,
      javaHome: jdk ? home(jdk) : process.env['JAVA_HOME'] ?? '',
      logDir,
      extraArgs: (options.buildArgs ?? '').split(/\s+/).filter(Boolean),
      timeoutMs: (options.buildTimeoutMinutes ?? 30) * 60000,
    });
}

export interface SecurityOptions extends ConfigOverrides {
  offline?: boolean | undefined;
  /** Apply the safe fixes on a branch, judged by build and tests. */
  fix?: boolean | undefined;
  buildArgs?: string | undefined;
  buildTimeoutMinutes?: number | undefined;
  /** How the application starts locally, and a URL that answers once it has. */
  start?: string | undefined;
  startUrl?: string | undefined;
  startTimeoutMinutes?: number | undefined;
  /** Injectable for tests: the OSV client's fetch. */
  fetcher?: Fetch | undefined;
  quietSummary?: boolean | undefined;
}

export async function runSecurity(options: SecurityOptions): Promise<SecurityScanResult> {
  const config = loadConfig(options);
  requireStore(config.dbPath, 'security reads file roles from the fact store. Run `upgradepilot scan` (or `extract`) first.');
  const db = openDatabase(config.dbPath, { mustExist: true });
  try {
    assertSchemaCurrent(db);
    const run = latestRun(db);
    if (run === null) throw new Error('no completed run in the fact store; run `upgradepilot scan` first');
    const result = await runSecurityScan({
      db,
      runId: run.id,
      repoPath: config.repoPath,
      // UPGRADEPILOT_OFFLINE=1 makes every run offline: CI, tests, an air-gapped machine.
      offline: options.offline === true || process.env['UPGRADEPILOT_OFFLINE'] === '1',
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      log: info,
    });
    if (!options.quietSummary) print(summarise(result));
    if (options.fix) {
      const report = await runSecurityFix({
        db,
        runId: run.id,
        repoPath: config.repoPath,
        maven: fixRunner(config.repoPath, options),
        resolved: resolvedVersions,
        log: info,
        start:
          options.start !== undefined && options.startUrl !== undefined
            ? { command: options.start, url: options.startUrl, timeoutMs: (options.startTimeoutMinutes ?? 5) * 60000 }
            : undefined,
      });
      print(
        `security: ${report.status} — ${report.applied.length} fix(es) applied, ${report.rejected.length} rejected, ` +
          `${report.decisions.length} decision(s) for you; see ${FIX_REPORT} on branch ${report.branch}`,
      );
    }
    return result;
  } finally {
    db.close();
  }
}

export function summarise(result: SecurityScanResult): string {
  const bySeverity = (level: string) => result.hits.filter((hit) => hit.severity === level).length;
  const vulnerable = result.vulnerable;
  return [
    `security: read ${result.filesRead} files; ${result.hits.length} problem line(s) — ${bySeverity('high')} high, ${bySeverity('medium')} medium, ${bySeverity('low')} low`,
    vulnerable === null
      ? `security: ${result.dependencies} dependencies; known vulnerabilities ${result.lookupError ? `not checked (${result.lookupError})` : 'not checked (offline)'}`
      : `security: ${result.dependencies} dependencies; ${vulnerable.length} with known vulnerabilities (${
          vulnerable.filter((entry) => entry.fixVersion !== null && entry.sameMajor).length
        } fixable by a same-major upgrade)`,
  ].join('\n');
}
