/**
 * The overview: what a CTO or engineering manager needs from this codebase in
 * one page — what it is, how current it is, and the few risks worth their
 * time, each with the evidence and a next step.
 *
 * Every sentence is assembled from facts: a count from the fact store, a
 * version from a build file, a dated lifecycle entry, a finding an algorithm
 * wrote with its citations. No model writes any of it. A risk is shown only
 * when its evidence is present; an absence is never filled with a guess.
 */

import type { Db } from '../db/database.js';
import { planUpgrade } from '../upgrade/survey.js';
import { TARGETS } from '../upgrade/targets.js';
import { busFactorRisks, topHotspots } from './hotspots.js';
import { readSecurityView } from './security-view.js';
import { LIFECYCLES } from './lifecycle-data.js';
import { LIFECYCLE_CITATION, readStack, type StackItem } from './lifecycle.js';

export type RiskLevel = 'high' | 'medium' | 'low';

export interface Risk {
  id: string;
  level: RiskLevel;
  title: string;
  /** Why it matters to the business, in one or two sentences. */
  why: string;
  /** The facts behind it, each short and cited. */
  evidence: string[];
  /** What to do next. */
  action: string;
  /** The report tab with the detail. */
  see: string;
}

export interface Glance {
  sourceFiles: number;
  languages: Array<{ language: string; files: number }>;
  endpoints: number;
  tables: number;
  routes: number;
  /** Distinct commit authors in the last `windowMonths`. */
  activeAuthors: number;
  recentCommits: number;
  windowMonths: number;
}

export interface UpgradeReadiness {
  product: string;
  from: string;
  to: string;
  /** Expected trouble the gap map has seen before, with how many places match. */
  expected: Array<{ title: string; disposition: string; places: number }>;
  command: string;
}

export interface Overview {
  verdict: string[];
  stack: StackItem[];
  lifecycleCitation: string;
  glance: Glance;
  risks: Risk[];
  readiness: UpgradeReadiness[];
}

export function buildOverview(db: Db, runId: number, repoPath: string, today: string, minCommits: number): Overview {
  const stack = safely(() => readStack(repoPath, today), []);
  const glance = readGlance(db, runId);
  const risks = [
    ...securityRisks(db, runId),
    ...stackRisks(stack),
    ...keyPersonRisk(db, runId, minCommits, glance),
    ...cycleRisk(db, runId),
    ...leakRisk(db, runId),
    ...driftRisk(db, runId),
  ]
    .sort((a, b) => rank(a.level) - rank(b.level))
    .slice(0, 5);
  const readiness = safely(() => upgradeReadiness(repoPath, stack), []);
  return { verdict: verdict(stack, glance, risks), stack, lifecycleCitation: LIFECYCLE_CITATION, glance, risks, readiness };
}

/** Committed credentials, known-vulnerable dependencies, and production config that opens the system. */
function securityRisks(db: Db, runId: number): Risk[] {
  const view = readSecurityView(db, runId);
  const risks: Risk[] = [];
  const secrets = view.issues.filter((issue) => issue.category === 'secret' && issue.severity === 'high');
  if (secrets.length > 0) {
    const lines = secrets.flatMap((issue) => issue.at.map((at) => `${at} — ${issue.title.replace(/ \(.*\)$/, '').toLowerCase()}`));
    risks.push({
      id: 'secrets',
      level: 'high',
      title: `${plural(lines.length, 'credential', 'credentials')} for production-like environments are committed to the repository`,
      why:
        'Anyone with access to the repository, any clone or backup of it, or its history can use them: payment, cloud, ' +
        'messaging or database access, with the application\'s rights. Removing them from the files does not remove them ' +
        'from history.',
      evidence: lines.slice(0, 6),
      action:
        'Rotate each credential at its provider first, then load it from the environment or a secret store; ' +
        '`upgradepilot security` lists every one (values are masked).',
      see: 'security',
    });
  }
  const serious = view.dependencies.filter((dep) => dep.severity === 'high');
  if (serious.length > 0) {
    const fixable = serious.filter((dep) => dep.disposition === 'fixable').length;
    risks.push({
      id: 'vulnerable-dependencies',
      level: 'high',
      title: `${plural(serious.length, 'dependency has', 'dependencies have')} known high-severity vulnerabilities`,
      why:
        'Published vulnerabilities come with public exploit details; attackers scan for exactly these versions. ' +
        `${fixable} of them can be fixed by a compatible (same-major) upgrade.`,
      evidence: serious.slice(0, 5).map((dep) => dep.title),
      action: 'Apply the compatible upgrades first; plan the rest with the framework upgrade. The Security tab lists the fixed version for each.',
      see: 'security',
    });
  }
  const config = view.issues.filter((issue) => issue.category === 'config' && issue.severity === 'high');
  if (config.length > 0) {
    risks.push({
      id: 'risky-config',
      level: 'high',
      title: `Production configuration opens the system in ${plural(config.length, 'way', 'ways')}`,
      why: 'These settings let other websites or the internet reach things that should be private.',
      evidence: config.map((issue) => `${issue.title} — ${issue.at[0] ?? ''}`).slice(0, 5),
      action: 'Each is a choice about who may access what; the Security tab gives the options for each.',
      see: 'security',
    });
  }
  return risks;
}

function rank(level: RiskLevel): number {
  return level === 'high' ? 0 : level === 'medium' ? 1 : 2;
}

function safely<T>(fn: () => T, fallback: T): T {
  try {
    return fn();
  } catch {
    return fallback;
  }
}

function count(db: Db, sql: string, ...params: unknown[]): number {
  return ((db.prepare(sql).get(...params) as { n: number } | undefined)?.n ?? 0) as number;
}

function readGlance(db: Db, runId: number): Glance {
  const languages = db
    .prepare(
      `SELECT language, COUNT(*) AS files FROM source_file f
         JOIN file_role r ON r.run_id = f.run_id AND r.path = f.path AND r.role = 'source'
        WHERE f.run_id = ? AND language IS NOT NULL GROUP BY language ORDER BY files DESC`,
    )
    .all(runId) as Array<{ language: string; files: number }>;
  const windowMonths = 6;
  const since = new Date(Date.now() - windowMonths * 30.44 * 86400000).toISOString();
  return {
    sourceFiles: languages.reduce((sum, entry) => sum + entry.files, 0),
    languages,
    endpoints: count(db, `SELECT COUNT(*) AS n FROM node WHERE run_id = ? AND kind = 'endpoint' AND is_stub = 0`, runId),
    tables: count(db, `SELECT COUNT(*) AS n FROM node WHERE run_id = ? AND kind = 'table' AND is_stub = 0`, runId),
    routes: count(db, `SELECT COUNT(*) AS n FROM node WHERE run_id = ? AND kind = 'route' AND is_stub = 0`, runId),
    activeAuthors: count(
      db,
      `SELECT COUNT(DISTINCT LOWER(COALESCE(author_email, author_name))) AS n FROM git_commit WHERE run_id = ? AND is_merge = 0 AND authored_at >= ?`,
      runId,
      since,
    ),
    recentCommits: count(db, `SELECT COUNT(*) AS n FROM git_commit WHERE run_id = ? AND is_merge = 0 AND authored_at >= ?`, runId, since),
    windowMonths,
  };
}

/** Frameworks past their vendor's free support: no more security fixes unless paid for. */
function stackRisks(stack: StackItem[]): Risk[] {
  const behind = stack.filter((item) => item.state === 'unsupported' || item.state === 'extended-only');
  return behind.map((item) => {
    const unsupported = item.state === 'unsupported';
    const line = item.cycle!.cycle;
    const paid = item.cycle!.extended;
    return {
      id: `stack-${item.product}`,
      level: unsupported ? 'high' : 'medium',
      title: `${item.name} ${line} ${unsupported ? 'is out of support' : 'is on paid extended support only'}`,
      why: unsupported
        ? `No security fixes have been published for ${item.name} ${line} since ${item.cycle!.eol}${
            paid ? ` (paid extended support ended ${paid})` : ''
          }. A vulnerability found in it now stays open, and upgrades get harder the longer they wait.`
        : `Free support ended ${item.cycle!.eol}; fixes now come only through a paid vendor contract, until ${paid}.`,
      evidence: [
        `${item.file} (${item.where}) declares ${item.version}`,
        ...(item.behind !== null && item.behind > 0 ? [`${item.behind} release line(s) behind the newest, ${item.latest}`] : []),
        `Lifecycle: ${LIFECYCLE_CITATION}`,
      ],
      action:
        item.product === 'spring-boot'
          ? 'Plan the upgrade: `upgradepilot upgrade plan --to 3.5` lists what will break, then `upgradepilot upgrade run` does it on a branch.'
          : `Plan an upgrade to a supported ${item.name} line (${item.latest} is the newest).`,
      see: 'overview',
    };
  });
}

/** Files that change often, are hard to change, and one person mostly changes: the code at risk if they leave. */
function keyPersonRisk(db: Db, runId: number, minCommits: number, glance: Glance): Risk[] {
  // With one active author, every file is "maintained by one person"; listing
  // files would understate it. The risk is the whole system.
  if (glance.recentCommits > 0 && glance.activeAuthors === 1) {
    return [
      {
        id: 'key-person',
        level: 'high',
        title: `One person made every commit in the last ${glance.windowMonths} months`,
        why:
          'All recent knowledge of this system sits with one engineer. If they are unavailable, fixes and releases stop, ' +
          'and nobody else has recent context to review their changes.',
        evidence: [`${glance.recentCommits} commits, 1 distinct author, in the last ${glance.windowMonths} months (git history)`],
        action: 'Bring a second engineer onto the codebase now: pair on the hotspot files first, and require review on every change.',
        see: 'coupling',
      },
    ];
  }
  const hot = new Map(topHotspots(db, runId, 25).map((spot) => [spot.path, spot]));
  const owned = busFactorRisks(db, runId, 200, minCommits).filter((spot) => spot.topAuthorShare >= 0.8 && hot.has(spot.path));
  if (owned.length === 0) return [];
  return [
    {
      id: 'key-person',
      level: owned.length >= 3 ? 'high' : 'medium',
      title: `${owned.length} of the most-changed, most complex files are maintained by one person`,
      why:
        'These are the files the team changes most and that are hardest to change. If the one person who maintains ' +
        'each is unavailable, work on them slows or stops.',
      evidence: owned
        .slice(0, 5)
        .map((spot) => `${spot.path}: ${Math.round(spot.topAuthorShare * 100)}% of ${spot.commits} commits by one author`),
      action: 'Pair a second engineer on these files, and review their changes, before anything urgent lands in them.',
      see: 'coupling',
    },
  ];
}

function cycleRisk(db: Db, runId: number): Risk[] {
  const cycles = db
    .prepare(`SELECT title, detail FROM finding WHERE run_id = ? AND rule = 'package-cycle' ORDER BY id`)
    .all(runId) as Array<{ title: string; detail: string }>;
  if (cycles.length === 0) return [];
  const sized = cycles
    .map((cycle) => ({ cycle, size: Number(/component of (\d+) packages/.exec(cycle.detail)?.[1] ?? 2) }))
    .sort((a, b) => b.size - a.size);
  const largest = sized[0]!.size;
  return [
    {
      id: 'cycles',
      level: largest >= 10 ? 'high' : 'medium',
      title:
        largest > 2
          ? `${largest} packages depend on each other in a loop`
          : `${cycles.length} pair(s) of packages depend on each other`,
      why:
        'Code in a dependency loop cannot be changed, tested or split out on its own: a change in one part can break ' +
        'any other. It is what makes a codebase slow to change and hard to divide between teams.',
      evidence: sized.slice(0, 3).map(({ cycle, size }) =>
        size > 2 ? `${cycle.title.replace(/^Package cycle: /, '')} — part of a loop of ${size} packages` : cycle.title.replace(/^Package cycle: /, ''),
      ),
      action: 'Break the loop at its weakest link (the evidence lists the edges); the Architecture tab shows the packages.',
      see: 'findings',
    },
  ];
}

function leakRisk(db: Db, runId: number): Risk[] {
  const leaks = db
    .prepare(`SELECT title FROM finding WHERE run_id = ? AND rule = 'unbounded-subscription' ORDER BY id`)
    .all(runId) as Array<{ title: string }>;
  if (leaks.length === 0) return [];
  return [
    {
      id: 'leaks',
      level: leaks.length >= 5 ? 'medium' : 'low',
      title: `${leaks.length} screen(s) keep running after the user leaves them`,
      why:
        'Each subscribes to something that outlives it (router events, a shared service, the window) and never ' +
        'unsubscribes, so the screen stays in memory and keeps reacting. In a long session the app slows and can ' +
        'misbehave.',
      evidence: leaks.slice(0, 5).map((leak) => leak.title),
      action: 'Add takeUntilDestroyed() (or takeUntil with ngOnDestroy) to each subscription listed.',
      see: 'findings',
    },
  ];
}

function driftRisk(db: Db, runId: number): Risk[] {
  const drift = db
    .prepare(`SELECT title FROM finding WHERE run_id = ? AND rule = 'schema-drift' AND severity = 'medium' ORDER BY id`)
    .all(runId) as Array<{ title: string }>;
  if (drift.length === 0) return [];
  return [
    {
      id: 'drift',
      level: 'medium',
      title: `${drift.length} place(s) where the code expects a database column or table that no migration creates`,
      why:
        'The application and its database disagree. Against a database built only from the migrations, those queries ' +
        'fail at run time.',
      evidence: drift.slice(0, 5).map((entry) => entry.title),
      action: 'For each, add the migration or fix the mapping.',
      see: 'data',
    },
  ];
}

function upgradeReadiness(repoPath: string, stack: StackItem[]): UpgradeReadiness[] {
  const boot = stack.find((item) => item.product === 'spring-boot');
  if (!boot || boot.state === 'supported') return [];
  // The newest line the vendor ships (lifecycle data, dated), reached through the newest recipe of its major.
  const newest = LIFECYCLES['spring-boot']?.cycles[0]?.cycle ?? '4.0';
  const target = TARGETS[newest] ?? TARGETS['4.0']!;
  const plan = planUpgrade(repoPath, target, []);
  return [
    {
      product: 'Spring Boot',
      from: boot.version,
      to: newest,
      expected: plan.expected.map((entry) => ({
        title: entry.category.title,
        disposition: entry.category.disposition,
        places: entry.hits.length + entry.more,
      })),
      command: 'upgradepilot upgrade plan --to latest',
    },
  ];
}

function verdict(stack: StackItem[], glance: Glance, risks: Risk[]): string[] {
  const frameworks = stack.filter((item) => item.product !== 'eclipse-temurin' && item.product !== 'nodejs');
  const describe =
    frameworks.length > 0
      ? frameworks.map((item) => `${item.name} ${item.cycle?.cycle ?? item.version}`).join(' and ')
      : glance.languages.map((entry) => entry.language).slice(0, 2).join(' and ') || 'source';
  const size = [
    `${glance.sourceFiles.toLocaleString('en-US')} source files`,
    glance.endpoints > 0 ? `${glance.endpoints} HTTP endpoints` : null,
    glance.tables > 0 ? `${glance.tables} database tables` : null,
    glance.routes > 0 ? `${glance.routes} screens (routes)` : null,
  ]
    .filter(Boolean)
    .join(', ');
  const sentences = [`${/^[AEIOU]/.test(describe) ? 'An' : 'A'} ${describe} codebase: ${size}.`];
  sentences.push(
    glance.recentCommits > 0
      ? `${plural(glance.activeAuthors, 'person', 'people')} made ${plural(glance.recentCommits, 'commit', 'commits')} in the last ${glance.windowMonths} months.`
      : `No commits in the last ${glance.windowMonths} months.`,
  );
  const out = stack.filter((item) => item.state === 'unsupported');
  if (out.length > 0) {
    sentences.push(
      `${out.map((item) => `${item.name} ${item.cycle!.cycle}`).join(' and ')} ${out.length === 1 ? 'no longer receives' : 'no longer receive'} security fixes.`,
    );
  }
  const high = risks.filter((risk) => risk.level === 'high').length;
  sentences.push(
    risks.length === 0
      ? 'Nothing below crossed the bar to be called a risk.'
      : `${plural(risks.length, 'risk', 'risks')} below${high > 0 ? `, ${high} of them high` : ''}; each lists its evidence and a next step.`,
  );
  return sentences;
}

function plural(n: number, one: string, many: string): string {
  return `${n.toLocaleString('en-US')} ${n === 1 ? one : many}`;
}
