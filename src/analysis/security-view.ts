/**
 * The security findings of a run, read back from the fact store into the
 * shape the report and the overview use. Derives nothing new: every field is
 * a line the scan wrote (src/security/scan.ts).
 */

import type { Db } from '../db/database.js';

export interface SecurityIssue {
  title: string;
  severity: 'high' | 'medium' | 'low' | 'info';
  rule: string;
  category: string;
  disposition: 'fixable' | 'decision' | 'review';
  why: string;
  fix: string;
  /** "path:line: masked excerpt". */
  at: string[];
}

export interface VulnerableDependencyView {
  title: string;
  severity: 'high' | 'medium' | 'low' | 'info';
  disposition: 'fixable' | 'decision';
  why: string;
  fix: string;
  direct: boolean;
  fixVersion: string | null;
  advisories: Array<{ id: string; severity: string; url: string; summary: string }>;
}

export interface SecurityView {
  ran: boolean;
  issues: SecurityIssue[];
  dependencies: VulnerableDependencyView[];
}

export function readSecurityView(db: Db, runId: number): SecurityView {
  const rows = db
    .prepare(`SELECT rule, title, detail, severity FROM finding WHERE run_id = ? AND rule IN ('security', 'vulnerable-dependency') ORDER BY id`)
    .all(runId) as Array<{ rule: string; title: string; detail: string | null; severity: SecurityIssue['severity'] }>;
  const issues: SecurityIssue[] = [];
  const dependencies: VulnerableDependencyView[] = [];
  for (const row of rows) {
    const lines = (row.detail ?? '').split('\n');
    const field = (name: string) => lines.find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2) ?? '';
    if (row.rule === 'security') {
      issues.push({
        title: row.title,
        severity: row.severity,
        rule: field('rule'),
        category: field('category'),
        disposition: (field('disposition') || 'review') as SecurityIssue['disposition'],
        why: field('why'),
        fix: field('fix'),
        at: lines.filter((line) => line.startsWith('at ')).map((line) => line.slice(3)),
      });
    } else {
      dependencies.push({
        title: row.title,
        severity: row.severity,
        disposition: (field('disposition') || 'decision') as VulnerableDependencyView['disposition'],
        why: field('why'),
        fix: field('fix'),
        direct: field('direct') === 'true',
        fixVersion: field('fixVersion') || null,
        advisories: lines
          .filter((line) => line.startsWith('advisory: '))
          .map((line) => {
            const [id = '', severity = '', url = '', ...summary] = line.slice('advisory: '.length).split(' ');
            return { id, severity, url, summary: summary.join(' ') };
          }),
      });
    }
  }
  const rank = (s: string) => (s === 'high' ? 0 : s === 'medium' ? 1 : s === 'low' ? 2 : 3);
  issues.sort((a, b) => rank(a.severity) - rank(b.severity));
  dependencies.sort((a, b) => rank(a.severity) - rank(b.severity));
  const ran = rows.length > 0 || (db.prepare(`SELECT 1 FROM source_file WHERE run_id = ? AND language = 'config' LIMIT 1`).get(runId) !== undefined);
  return { ran, issues, dependencies };
}
