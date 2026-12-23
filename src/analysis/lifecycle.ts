/**
 * Which framework versions a repository declares, and where each stands in
 * its vendor's support lifecycle.
 *
 * The version is a fact from a build file (pom.xml, a Gradle script,
 * package.json), cited by file. The lifecycle is a dated external fact
 * (lifecycle-data.ts), cited by source and retrieval date. Nothing here is
 * inferred: a version that is not written where these readers look is left
 * out, never guessed.
 */

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

import { detectBuildTool } from '../upgrade/build-tool.js';
import { LIFECYCLES, LIFECYCLE_SOURCE, RETRIEVED, type Cycle } from './lifecycle-data.js';

export type Product = keyof typeof LIFECYCLES;

export interface DeclaredVersion {
  product: Product;
  /** As written, e.g. "2.2.5.RELEASE", "~13.2.3", "1.8". */
  version: string;
  /** Repository-relative file, and what in it, e.g. "gradle.properties spring_boot_version". */
  file: string;
  where: string;
}

export type SupportState = 'supported' | 'extended-only' | 'unsupported' | 'unknown';

export interface StackItem extends DeclaredVersion {
  name: string;
  /** The release line the version belongs to, when the table has it. */
  cycle: Cycle | null;
  state: SupportState;
  /** The newest line in the table. */
  latest: string | null;
  /** Release lines between this one and the newest (0 when current). */
  behind: number | null;
}

export const LIFECYCLE_CITATION = `${LIFECYCLE_SOURCE}, retrieved ${RETRIEVED}`;

/** Every framework version the repository declares, with its support state on `today` (YYYY-MM-DD). */
export function readStack(repoPath: string, today: string): StackItem[] {
  return declaredVersions(repoPath).map((declared) => assess(declared, today));
}

export function declaredVersions(repoPath: string): DeclaredVersion[] {
  const found: DeclaredVersion[] = [];
  const tool = detectBuildTool(repoPath);
  if (tool !== null) {
    if (tool.facts.bootVersion) {
      found.push({
        product: 'spring-boot',
        version: tool.facts.bootVersion,
        file: tool.facts.buildFile,
        where: tool.facts.bootVersionFrom ?? tool.facts.buildFile,
      });
    }
    if (tool.facts.javaVersion) {
      found.push({ product: 'eclipse-temurin', version: tool.facts.javaVersion, file: tool.facts.buildFile, where: 'declared Java level' });
    }
  }
  for (const manifest of packageManifests(repoPath)) {
    let json: { dependencies?: Record<string, string>; devDependencies?: Record<string, string>; engines?: Record<string, string> };
    try {
      json = JSON.parse(readFileSync(join(repoPath, manifest), 'utf8'));
    } catch {
      continue;
    }
    const deps = { ...json.devDependencies, ...json.dependencies };
    if (deps['@angular/core']) found.push({ product: 'angular', version: deps['@angular/core'], file: manifest, where: '@angular/core' });
    if (deps['react']) found.push({ product: 'react', version: deps['react'], file: manifest, where: 'react' });
  }
  // The Node version a project runs on, when it pins one. `engines.node` is a
  // minimum ("8.9 or anything newer"), not what runs, so it is not used.
  for (const pin of ['.nvmrc', '.node-version']) {
    try {
      const version = readFileSync(join(repoPath, pin), 'utf8').trim();
      if (/^v?\d/.test(version)) found.push({ product: 'nodejs', version, file: pin, where: 'pinned Node version' });
    } catch {
      // not pinned this way
    }
  }
  return found;
}

/** package.json files at the root and up to three levels down, outside node_modules. */
function packageManifests(repoPath: string): string[] {
  const out: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (existsSync(join(dir, 'package.json'))) out.push(relative(repoPath, join(dir, 'package.json')).split('\\').join('/'));
    if (depth === 0) return;
    let entries: import('node:fs').Dirent[];
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.isDirectory() || entry.name === 'node_modules' || entry.name.startsWith('.') || entry.name === 'dist' || entry.name === 'build') continue;
      walk(join(dir, entry.name), depth - 1);
    }
  };
  walk(repoPath, 3);
  return out;
}

/** The release line a declared version belongs to, in the table's own naming. */
export function cycleOf(product: Product, version: string): string | null {
  const bare = version.replace(/^[\^~>=<v\s]+/, '');
  const parts = bare.split(/[.\-+\s]/).filter((part) => /^\d+$/.test(part));
  if (parts.length === 0) return null;
  if (product === 'spring-boot') return parts.length >= 2 ? `${parts[0]}.${parts[1]}` : null;
  if (product === 'eclipse-temurin' && parts[0] === '1' && parts[1]) return parts[1];
  return parts[0] as string;
}

export function assess(declared: DeclaredVersion, today: string): StackItem {
  const table = LIFECYCLES[declared.product]!;
  const cycleName = cycleOf(declared.product, declared.version);
  const index = cycleName === null ? -1 : table.cycles.findIndex((cycle) => cycle.cycle === cycleName);
  const cycle = index >= 0 ? (table.cycles[index] as Cycle) : null;
  const latest = table.cycles[0]?.cycle ?? null;
  let state: SupportState = 'unknown';
  if (cycle !== null) {
    if (cycle.eol === false || cycle.eol > today) state = 'supported';
    else if (cycle.extended !== null && cycle.extended > today) state = 'extended-only';
    else state = 'unsupported';
  }
  // "Release lines behind" means something where every line is a release
  // teams adopt. Java and Node interleave short-lived non-LTS lines, so a count
  // there misleads; it is left out.
  const countsLines = declared.product === 'spring-boot' || declared.product === 'angular' || declared.product === 'react';
  return { ...declared, name: table.name, cycle, state, latest, behind: countsLines && index >= 0 ? index : null };
}
