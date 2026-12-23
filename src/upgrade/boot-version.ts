/**
 * Spring Boot lines past the newest OpenRewrite recipe — ADR-0047, amended.
 * The open-source rewrite-spring stops at UpgradeSpringBoot_4_0; 4.1 and 4.2
 * exist only in a commercial recipe repository. A later 4.x target therefore
 * runs the 4.0 recipe (the large change: Jakarta EE 11, Spring Framework 7,
 * modular starters), then moves the Boot version itself to the newest patch
 * of the target line, where the build declares it. What that move breaks is
 * what the loop's known fixes and AI attempts are for, judged like any other.
 */

import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { BuildTool } from './build-tool.js';

export const BOOT_METADATA = 'https://repo1.maven.org/maven2/org/springframework/boot/spring-boot/maven-metadata.xml';

/** line → newest GA patch, from Maven Central's maven-metadata.xml. Milestones and RCs are not releases. */
export function latestBootLines(xml: string): Map<string, string> {
  const lines = new Map<string, string>();
  const versions = [...xml.matchAll(/<version>(\d+)\.(\d+)\.(\d+)<\/version>/g)];
  for (const [, major, minor, patch] of versions) {
    const line = `${major}.${minor}`;
    const seen = lines.get(line);
    if (seen === undefined || Number(seen.split('.')[2]) < Number(patch)) lines.set(line, `${major}.${minor}.${patch}`);
  }
  return new Map([...lines.entries()].sort(([a], [b]) => compareLine(a, b)));
}

export function compareLine(a: string, b: string): number {
  const [aMajor = 0, aMinor = 0] = a.split('.').map(Number);
  const [bMajor = 0, bMinor = 0] = b.split('.').map(Number);
  return aMajor - bMajor || aMinor - bMinor;
}

export async function fetchBootLines(fetcher: (url: string) => Promise<{ ok: boolean; text(): Promise<string> }> = fetch): Promise<Map<string, string>> {
  const response = await fetcher(BOOT_METADATA);
  if (!response.ok) throw new Error(`Maven Central did not answer for Spring Boot's releases (${BOOT_METADATA})`);
  return latestBootLines(await response.text());
}

const esc = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

export interface GradleFiles {
  script: string;
  properties: string | null;
  catalog: string | null;
}

/** The Boot version, from `from` to `to`, where a Gradle build declares it; null when none of the places holds it. */
export function setBootVersionGradle(files: GradleFiles, from: string, to: string): GradleFiles | null {
  const v = esc(from);
  const plugin = new RegExp(`(id\\s*\\(?\\s*["']org\\.springframework\\.boot["']\\s*\\)?\\s*version\\s*\\(?\\s*["'])${v}(["'])`);
  if (plugin.test(files.script)) return { ...files, script: files.script.replace(plugin, `$1${to}$2`) };
  const names = '(?:springBootVersion|spring_boot_version|spring-boot\\.version|springBoot\\.version)';
  const property = new RegExp(`^(\\s*${names}\\s*=\\s*)${v}\\s*$`, 'm');
  if (files.properties !== null && property.test(files.properties)) return { ...files, properties: files.properties.replace(property, `$1${to}`) };
  const ext = new RegExp(`(${names}\\s*=\\s*["'])${v}(["'])`);
  if (ext.test(files.script)) return { ...files, script: files.script.replace(ext, `$1${to}$2`) };
  const classpath = new RegExp(`(org\\.springframework\\.boot:spring-boot-gradle-plugin:)${v}\\b`);
  if (classpath.test(files.script)) return { ...files, script: files.script.replace(classpath, `$1${to}`) };
  const catalog = new RegExp(`^(\\s*(?:spring-?boot|springBoot)\\s*=\\s*")${v}(")`, 'm');
  if (files.catalog !== null && catalog.test(files.catalog)) return { ...files, catalog: files.catalog.replace(catalog, `$1${to}$2`) };
  return null;
}

/** The same for Maven: spring-boot-starter-parent, an imported spring-boot-dependencies, or spring-boot.version. */
export function setBootVersionMaven(pom: string, from: string, to: string): string | null {
  const v = esc(from);
  for (const artifact of ['spring-boot-starter-parent', 'spring-boot-dependencies']) {
    const block = new RegExp(`(<artifactId>${artifact}</artifactId>\\s*<version>)${v}(</version>)`);
    if (block.test(pom)) return pom.replace(block, `$1${to}$2`);
  }
  const property = new RegExp(`(<spring-boot\\.version>)${v}(</spring-boot\\.version>)`);
  if (property.test(pom)) return pom.replace(property, `$1${to}$2`);
  return null;
}

/** Apply the move to the repository's build files; false when the version is not where these readers look. */
export function setBootVersion(repoPath: string, tool: BuildTool, from: string, to: string): boolean {
  const read = (file: string) => {
    try {
      return readFileSync(join(repoPath, file), 'utf8');
    } catch {
      return null;
    }
  };
  if (tool.kind === 'maven') {
    const next = setBootVersionMaven(read('pom.xml') ?? '', from, to);
    if (next === null) return false;
    writeFileSync(join(repoPath, 'pom.xml'), next);
    return true;
  }
  const files = { script: read(tool.facts.buildFile) ?? '', properties: read('gradle.properties'), catalog: read('gradle/libs.versions.toml') };
  const next = setBootVersionGradle(files, from, to);
  if (next === null) return false;
  if (next.script !== files.script) writeFileSync(join(repoPath, tool.facts.buildFile), next.script);
  if (next.properties !== null && next.properties !== files.properties) writeFileSync(join(repoPath, 'gradle.properties'), next.properties);
  if (next.catalog !== null && next.catalog !== files.catalog) writeFileSync(join(repoPath, 'gradle/libs.versions.toml'), next.catalog);
  return true;
}
