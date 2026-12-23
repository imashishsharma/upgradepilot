/**
 * The upgrade paths `upgradepilot upgrade` knows, and the recipe versions it
 * pins — ADR-0047. Pinned so a run is reproducible; overridable because
 * rewrite-spring moves faster than upgradepilot releases.
 */

export interface UpgradeTarget {
  /** As given on the command line. */
  id: string;
  /** The Boot line the recipe lands on. */
  boot: string;
  recipe: string;
  /** The lowest Java the target Boot line runs on. */
  minJava: number;
  /**
   * Past the newest recipe: the exact Boot release to move to after the
   * recipe has run (the newest patch of the target line, read from Maven
   * Central at run time). Absent when the recipe lands on the line itself.
   */
  landOn?: string;
}

/** The newest line an open-source recipe exists for, per major. */
const RECIPE_FOR_MAJOR: Record<number, string> = { 3: '3.5', 4: '4.0' };

/**
 * `3.5`, `4.0`: a recipe's own line. `4.1`, `4.2`, `latest`: the newest
 * recipe of that major, then the version moved to the newest patch of the
 * line. `lines` is line → newest GA patch (boot-version.ts).
 */
export function resolveTarget(to: string, lines: Map<string, string> | null): UpgradeTarget {
  const fixed = TARGETS[to];
  if (fixed !== undefined && to !== 'latest') return fixed;
  if (lines === null) throw new Error(`"${to}" needs Spring Boot's release list from Maven Central, which could not be read; use --to 3.5 or --to 4.0.`);
  const supported = [...lines.keys()].filter((line) => RECIPE_FOR_MAJOR[Number(line.split('.')[0])] !== undefined);
  const line = to === 'latest' ? supported.at(-1) : to;
  const landOn = line === undefined ? undefined : lines.get(line);
  if (line === undefined || landOn === undefined || !supported.includes(line)) {
    const noRecipe = line !== undefined && lines.has(line) ? ` (no open-source recipe reaches Spring Boot ${line.split('.')[0]} yet)` : '';
    throw new Error(`unknown target "${to}"${noRecipe}; released lines upgradepilot can reach: ${supported.filter((l) => Number(l.split('.')[0]) >= 3).join(', ')}, or latest`);
  }
  const major = Number(line.split('.')[0]);
  const base = TARGETS[RECIPE_FOR_MAJOR[major]!]!;
  if (base.boot === line) return base;
  return { ...base, id: to, boot: line, landOn };
}

export const TARGETS: Record<string, UpgradeTarget> = {
  '3.5': {
    id: '3.5',
    boot: '3.5',
    recipe: 'org.openrewrite.java.spring.boot3.UpgradeSpringBoot_3_5',
    minJava: 17,
  },
  '4.0': {
    id: '4.0',
    boot: '4.0',
    recipe: 'org.openrewrite.java.spring.boot4.UpgradeSpringBoot_4_0',
    minJava: 17,
  },
};

/** The versions the gap map ran (bench/upgrade-gap, 2026-09-29). */
export const REWRITE_PLUGIN_VERSION = '6.46.1';
/**
 * The OpenRewrite Gradle plugin on the same rewrite core (8.89.0) as the Maven
 * plugin above. 7.40.0 and later are on the Plugin Portal but need a
 * rewrite-bom (8.91.0) that only the Code Genome repository serves.
 */
export const REWRITE_GRADLE_PLUGIN_VERSION = '7.39.0';
/** The Gradle a known fix moves an outdated wrapper to: runs on JDK 8–24, and Boot 3.5 and 4.0 support it. */
export const GRADLE_WRAPPER_TARGET = '8.14.3';
export const REWRITE_SPRING_VERSION = '6.37.1';

/** True when `version` is older than the target line (so there is an upgrade to do). */
export function needsUpgrade(version: string, target: UpgradeTarget): boolean {
  const [major, minor] = version.split('.').map((part) => Number.parseInt(part, 10));
  const [tMajor, tMinor] = target.boot.split('.').map((part) => Number.parseInt(part, 10));
  if (major === undefined || Number.isNaN(major)) return true;
  if (major !== tMajor) return major < (tMajor as number);
  return (minor ?? 0) < (tMinor ?? 0);
}
