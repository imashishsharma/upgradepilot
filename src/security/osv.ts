/**
 * Known vulnerabilities from OSV (https://osv.dev), the open vulnerability
 * database behind GitHub advisories, PyPA, Go and others.
 *
 * The one network call upgradepilot makes outside the interpretation layer
 * (ADR-0049). What leaves the machine: package names and exact versions,
 * nothing else — no code, no paths, no repository name. It is announced each
 * time and skipped with `--offline`.
 */

import type { Dependency } from './deps.js';

export const OSV_API = 'https://api.osv.dev/v1';

export interface Vulnerability {
  id: string;
  /** CVE ids and other names it is known by. */
  aliases: string[];
  summary: string;
  severity: 'critical' | 'high' | 'medium' | 'low' | 'unknown';
  /** Versions that fix it, for this package. */
  fixed: string[];
  url: string;
}

export interface VulnerableDependency {
  dependency: Dependency;
  vulnerabilities: Vulnerability[];
  /** The lowest fixed version above the current one that every vulnerability agrees on, when there is one. */
  fixVersion: string | null;
  /** That fix keeps the major version, so it is the compatible kind of bump. */
  sameMajor: boolean;
}

export type Fetch = (url: string, init?: { method?: string; body?: string; headers?: Record<string, string> }) => Promise<{
  ok: boolean;
  status: number;
  json(): Promise<unknown>;
}>;

interface OsvVuln {
  id: string;
  aliases?: string[];
  summary?: string;
  details?: string;
  database_specific?: { severity?: string };
  affected?: Array<{
    package?: { name?: string; ecosystem?: string };
    ranges?: Array<{ events?: Array<{ introduced?: string; fixed?: string }> }>;
  }>;
}

export async function lookUp(deps: Dependency[], fetcher: Fetch = fetch as unknown as Fetch): Promise<VulnerableDependency[]> {
  if (deps.length === 0) return [];
  const hits: Array<{ dep: Dependency; ids: string[] }> = [];
  for (let start = 0; start < deps.length; start += 1000) {
    const batch = deps.slice(start, start + 1000);
    const response = await fetcher(`${OSV_API}/querybatch`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ queries: batch.map((dep) => ({ package: { name: dep.name, ecosystem: dep.ecosystem }, version: dep.version })) }),
    });
    if (!response.ok) throw new Error(`OSV answered ${response.status} to the batch query`);
    const body = (await response.json()) as { results?: Array<{ vulns?: Array<{ id: string }> }> };
    (body.results ?? []).forEach((result, i) => {
      const ids = (result.vulns ?? []).map((vuln) => vuln.id);
      if (ids.length > 0) hits.push({ dep: batch[i]!, ids });
    });
  }

  const ids = [...new Set(hits.flatMap((hit) => hit.ids))];
  const details = new Map<string, OsvVuln>();
  const queue = [...ids];
  const worker = async () => {
    for (let id = queue.shift(); id !== undefined; id = queue.shift()) {
      const response = await fetcher(`${OSV_API}/vulns/${encodeURIComponent(id)}`);
      if (response.ok) details.set(id, (await response.json()) as OsvVuln);
    }
  };
  await Promise.all(Array.from({ length: Math.min(8, queue.length) }, worker));

  return hits.map(({ dep, ids: vulnIds }) => {
    const vulnerabilities = vulnIds.map((id) => toVulnerability(details.get(id) ?? { id }, dep));
    // Every vulnerability must be fixed by the chosen version.
    const candidates = vulnerabilities.map((vuln) => vuln.fixed.filter((version) => compareVersions(version, dep.version) > 0).sort(compareVersions)[0]);
    const fixVersion = candidates.some((candidate) => candidate === undefined)
      ? null
      : (candidates.sort((a, b) => compareVersions(b!, a!))[0] ?? null) as string | null;
    return {
      dependency: dep,
      vulnerabilities,
      fixVersion,
      sameMajor: fixVersion !== null && major(fixVersion) === major(dep.version),
    };
  });
}

function toVulnerability(raw: OsvVuln, dep: Dependency): Vulnerability {
  const fixed = new Set<string>();
  for (const affected of raw.affected ?? []) {
    if (affected.package?.name !== dep.name) continue;
    for (const range of affected.ranges ?? []) for (const event of range.events ?? []) if (event.fixed) fixed.add(event.fixed);
  }
  const level = (raw.database_specific?.severity ?? '').toLowerCase();
  const severity =
    level === 'critical' ? 'critical' : level === 'high' ? 'high' : level === 'moderate' || level === 'medium' ? 'medium' : level === 'low' ? 'low' : 'unknown';
  return {
    id: raw.id,
    aliases: raw.aliases ?? [],
    summary: (raw.summary ?? raw.details ?? '').split('\n')[0]!.slice(0, 200),
    severity,
    fixed: [...fixed],
    url: `https://osv.dev/vulnerability/${raw.id}`,
  };
}

function major(version: string): string {
  return version.split(/[.\-]/)[0] ?? version;
}

/** Numeric-first version comparison, good enough for Maven and npm release versions. */
export function compareVersions(a: string, b: string): number {
  const parts = (v: string) => v.split(/[.\-+]/).map((part) => (/^\d+$/.test(part) ? Number(part) : part));
  const pa = parts(a);
  const pb = parts(b);
  for (let i = 0; i < Math.max(pa.length, pb.length); i += 1) {
    const x = pa[i];
    const y = pb[i];
    if (x === undefined) return typeof y === 'number' ? -1 : 1; // 1.0 < 1.0.1; 1.0 > 1.0-beta
    if (y === undefined) return typeof x === 'number' ? 1 : -1;
    if (typeof x === 'number' && typeof y === 'number') {
      if (x !== y) return x - y;
    } else if (typeof x === 'number') return 1;
    else if (typeof y === 'number') return -1;
    else if (x !== y) return x < y ? -1 : 1;
  }
  return 0;
}
