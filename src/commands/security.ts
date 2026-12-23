/**
 * `stratigraph security` — scan a repository for security problems (ADR-0049).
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

export interface SecurityOptions extends ConfigOverrides {
  offline?: boolean | undefined;
  /** Injectable for tests: the OSV client's fetch. */
  fetcher?: Fetch | undefined;
  quietSummary?: boolean | undefined;
}

export async function runSecurity(options: SecurityOptions): Promise<SecurityScanResult> {
  const config = loadConfig(options);
  requireStore(config.dbPath, 'security reads file roles from the fact store. Run `stratigraph scan` (or `extract`) first.');
  const db = openDatabase(config.dbPath, { mustExist: true });
  try {
    assertSchemaCurrent(db);
    const run = latestRun(db);
    if (run === null) throw new Error('no completed run in the fact store; run `stratigraph scan` first');
    const result = await runSecurityScan({
      db,
      runId: run.id,
      repoPath: config.repoPath,
      // STRATIGRAPH_OFFLINE=1 makes every run offline: CI, tests, an air-gapped machine.
      offline: options.offline === true || process.env['STRATIGRAPH_OFFLINE'] === '1',
      ...(options.fetcher ? { fetcher: options.fetcher } : {}),
      log: info,
    });
    if (!options.quietSummary) print(summarise(result));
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
