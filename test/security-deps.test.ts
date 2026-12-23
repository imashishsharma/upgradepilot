import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { coordinatesOfJar, mavenDependencies, npmDependencies } from '../src/security/deps.js';
import { compareVersions, lookUp, type Fetch } from '../src/security/osv.js';

function dir(files: Record<string, string>): string {
  const root = mkdtempSync(join(tmpdir(), 'upgradepilot-deps-'));
  for (const [path, text] of Object.entries(files)) writeFileSync(join(root, path), text);
  return root;
}

describe('the dependency inventory', () => {
  it('reads coordinates from Gradle and Maven cache paths', () => {
    expect(coordinatesOfJar('/h/.gradle/caches/modules-2/files-2.1/com.fasterxml.jackson.core/jackson-databind/2.10.2/abc/jackson-databind-2.10.2.jar')).toEqual({
      name: 'com.fasterxml.jackson.core:jackson-databind',
      version: '2.10.2',
    });
    expect(coordinatesOfJar('/h/.m2/repository/org/yaml/snakeyaml/1.25/snakeyaml-1.25.jar')).toEqual({ name: 'org.yaml:snakeyaml', version: '1.25' });
    expect(coordinatesOfJar('/opt/lib/whatever.jar')).toBeNull();
  });

  it('marks a Maven dependency direct when the build file names it', () => {
    const root = dir({
      'build.gradle': 'dependencies { implementation "org.yaml:snakeyaml:1.25" }',
      'cp.txt': '/h/.m2/repository/org/yaml/snakeyaml/1.25/snakeyaml-1.25.jar\n/h/.m2/repository/org/slf4j/slf4j-api/1.7.30/slf4j-api-1.7.30.jar\n',
    });
    expect(mavenDependencies(root, join(root, 'cp.txt'), ['build.gradle']).map((d) => [d.name, d.direct])).toEqual([
      ['org.yaml:snakeyaml', true],
      ['org.slf4j:slf4j-api', false],
    ]);
  });

  it('reads exact npm versions from package-lock v3 and yarn.lock v1, never from a range', () => {
    const lock = dir({
      'package.json': JSON.stringify({ dependencies: { lodash: '^4.17.0' } }),
      'package-lock.json': JSON.stringify({ lockfileVersion: 3, packages: { '': {}, 'node_modules/lodash': { version: '4.17.15' }, 'node_modules/a/node_modules/minimist': { version: '0.0.8', dev: true } } }),
    });
    expect(npmDependencies(lock).map((d) => `${d.name}@${d.version}:${d.direct}:${d.developmentOnly === true}`).sort()).toEqual([
      'lodash@4.17.15:true:false',
      'minimist@0.0.8:false:true',
    ]);
    const yarn = dir({
      'package.json': JSON.stringify({ dependencies: { '@angular/core': '~13.2.3' } }),
      'yarn.lock': '# yarn lockfile v1\n\n"@angular/core@~13.2.3":\n  version "13.2.7"\n  resolved "x"\n\nminimist@^1.2.0, minimist@^1.2.5:\n  version "1.2.5"\n',
    });
    expect(npmDependencies(yarn).map((d) => `${d.name}@${d.version}:${d.direct}`)).toEqual(['@angular/core@13.2.7:true', 'minimist@1.2.5:false']);
  });
});

describe('the OSV lookup', () => {
  it('orders versions numerically', () => {
    expect(compareVersions('2.10.2', '2.9.10')).toBeGreaterThan(0);
    expect(compareVersions('1.0', '1.0.1')).toBeLessThan(0);
    expect(compareVersions('2.2.5.RELEASE', '2.2.5')).toBeLessThan(0);
  });

  it('sends only names and versions, and picks the lowest version that fixes every advisory', async () => {
    const sent: string[] = [];
    const fetcher: Fetch = async (url, init) => {
      sent.push(`${init?.method ?? 'GET'} ${url} ${init?.body ?? ''}`);
      if (url.endsWith('/querybatch')) return { ok: true, status: 200, json: async () => ({ results: [{ vulns: [{ id: 'GHSA-1' }, { id: 'GHSA-2' }] }, {}] }) };
      const fixed = url.endsWith('GHSA-1') ? '2.10.5' : '2.12.1';
      return {
        ok: true,
        status: 200,
        json: async () => ({
          id: url.split('/').pop(),
          aliases: ['CVE-2020-0001'],
          summary: 'Deserialisation flaw',
          database_specific: { severity: 'HIGH' },
          affected: [{ package: { name: 'com.fasterxml.jackson.core:jackson-databind', ecosystem: 'Maven' }, ranges: [{ events: [{ introduced: '0' }, { fixed }] }] }],
        }),
      };
    };
    const deps = [
      { ecosystem: 'Maven' as const, name: 'com.fasterxml.jackson.core:jackson-databind', version: '2.10.2', source: 'resolved classpath', direct: true },
      { ecosystem: 'npm' as const, name: 'left-pad', version: '1.3.0', source: 'package-lock.json', direct: true },
    ];
    const [vulnerable, ...rest] = await lookUp(deps, fetcher);
    expect(rest).toEqual([]);
    expect(vulnerable).toMatchObject({ fixVersion: '2.12.1', sameMajor: true });
    expect(vulnerable!.vulnerabilities.map((v) => v.severity)).toEqual(['high', 'high']);
    const batch = JSON.parse(sent[0]!.split(' ').slice(2).join(' '));
    expect(batch.queries[0]).toEqual({ package: { name: 'com.fasterxml.jackson.core:jackson-databind', ecosystem: 'Maven' }, version: '2.10.2' });
    expect(Object.keys(batch.queries[0]).sort()).toEqual(['package', 'version']);
  });
});
