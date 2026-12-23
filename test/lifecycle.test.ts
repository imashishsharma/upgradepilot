import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { assess, cycleOf, readStack } from '../src/analysis/lifecycle.js';

function repo(files: Record<string, string>): string {
  const dir = mkdtempSync(join(tmpdir(), 'upgradepilot-lifecycle-'));
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(dir, path)), { recursive: true });
    writeFileSync(join(dir, path), text);
  }
  return dir;
}

describe('framework lifecycles', () => {
  it('maps a declared version to its release line', () => {
    expect(cycleOf('spring-boot', '2.2.5.RELEASE')).toBe('2.2');
    expect(cycleOf('angular', '~13.2.3')).toBe('13');
    expect(cycleOf('react', '^18.2.0')).toBe('18');
    expect(cycleOf('eclipse-temurin', '1.8')).toBe('8');
    expect(cycleOf('eclipse-temurin', '17')).toBe('17');
    expect(cycleOf('angular', 'latest')).toBeNull();
  });

  it('says unsupported only after the community end-of-life date, and extended-only when a paid tier remains', () => {
    const boot = (version: string, today: string) => assess({ product: 'spring-boot', version, file: 'pom.xml', where: 'parent' }, today);
    expect(boot('2.7.18', '2023-06-01').state).toBe('supported');
    expect(boot('2.7.18', '2026-12-23').state).toBe('extended-only');
    expect(boot('2.2.5.RELEASE', '2026-12-23').state).toBe('unsupported');
    expect(boot('9.9.9', '2026-12-23').state).toBe('unknown');
  });

  it('reads versions from build files, and ignores an engines minimum', () => {
    const dir = repo({
      'pom.xml': '<project><parent><groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter-parent</artifactId><version>3.3.4</version></parent><properties><java.version>17</java.version></properties></project>',
      'web/package.json': JSON.stringify({ dependencies: { '@angular/core': '~13.2.3' }, engines: { node: '>=8.9.0' } }),
    });
    const stack = readStack(dir, '2026-12-23');
    expect(stack.map((item) => [item.product, item.version, item.file])).toEqual([
      ['spring-boot', '3.3.4', 'pom.xml'],
      ['eclipse-temurin', '17', 'pom.xml'],
      ['angular', '~13.2.3', 'web/package.json'],
    ]);
    expect(stack.find((item) => item.product === 'angular')).toMatchObject({ state: 'unsupported', behind: 9 });
    expect(stack.find((item) => item.product === 'eclipse-temurin')).toMatchObject({ state: 'supported', behind: null });
  });
});
