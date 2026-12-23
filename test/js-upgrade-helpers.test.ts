import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { chooseNode } from '../src/upgrade/js/node.js';
import { packageManagerOf, peerRangesOn, removeAddedDuplicates, setDependencyVersion } from '../src/upgrade/js/project.js';
import { projectRegistry } from '../src/upgrade/js/registry.js';
import { readTestResults } from '../src/upgrade/js/tests.js';
import { guardrailViolations } from '../src/upgrade/fixer.js';

describe('JS upgrade helpers', () => {
  it('sets a dependency range in place, keeping its prefix and the file around it', () => {
    const text = '{\n  "name": "x",\n  "dependencies": {\n    "primeng": "~13.4.1",\n    "rxjs": "6.6.0"\n  },\n  "devDependencies": {\n    "@angular/cli": "^13.2.5"\n  }\n}\n';
    expect(setDependencyVersion(text, 'primeng', '14.0.0')).toBe(text.replace('~13.4.1', '~14.0.0'));
    expect(setDependencyVersion(text, '@angular/cli', '14.2.0')).toBe(text.replace('^13.2.5', '^14.2.0'));
    expect(setDependencyVersion(text, 'rxjs', '7.8.1')).toBe(text.replace('"6.6.0"', '"7.8.1"'));
    expect(setDependencyVersion(text, 'lodash', '4.0.0')).toBeNull();
  });

  it('reads the peer ranges the other installed dependencies hold a library to (TypeScript under the Angular compiler)', () => {
    const dir = mkdtempSync(join(tmpdir(), 'upgradepilot-js-'));
    for (const [name, manifest] of Object.entries({
      '@angular/compiler-cli': { version: '15.2.10', peerDependencies: { typescript: '>=4.8.2 <5.0' } },
      '@angular-devkit/build-angular': { version: '15.2.11', peerDependencies: { typescript: '>=4.8.2 <5.0', karma: '^6.3.0' } },
      typescript: { version: '4.9.5', peerDependencies: { typescript: '*' } },
    })) {
      mkdirSync(join(dir, 'node_modules', name), { recursive: true });
      writeFileSync(join(dir, 'node_modules', name, 'package.json'), JSON.stringify(manifest));
    }
    const dependencies = ['@angular/compiler-cli', '@angular-devkit/build-angular', 'typescript', 'lodash'].map((name) => ({ name, range: '*', dev: true }));
    expect(peerRangesOn(dir, 'typescript', dependencies)).toEqual(['>=4.8.2 <5.0', '>=4.8.2 <5.0']);
    expect(peerRangesOn(dir, 'rxjs', dependencies)).toEqual([]);
  });

  it('knows the package manager from the lockfile, and the registry from the project config', () => {
    const dir = mkdtempSync(join(tmpdir(), 'upgradepilot-js-'));
    expect(packageManagerOf(dir)).toBe('npm');
    writeFileSync(join(dir, 'yarn.lock'), '# yarn lockfile v1\n');
    expect(packageManagerOf(dir)).toBe('yarn');
    writeFileSync(join(dir, 'yarn.lock'), '__metadata:\n  version: 6\n');
    expect(packageManagerOf(dir)).toBe('yarn-berry');
    expect(projectRegistry(dir, {})).toBe('https://registry.npmjs.org');
    writeFileSync(join(dir, '.npmrc'), 'registry=https://npm.example.invalid/\n');
    expect(projectRegistry(dir, {})).toBe('https://npm.example.invalid');
    expect(projectRegistry(dir, { npm_config_registry: 'https://env.example.invalid' })).toBe('https://env.example.invalid');
  });

  it('runs a hop on the oldest Node both releases accept, or else the oldest the new one does', () => {
    const runtimes = [
      { version: '16.20.2', bin: '/a' },
      { version: '18.20.4', bin: '/b' },
      { version: '24.14.0', bin: '/c' },
    ];
    expect(chooseNode(runtimes, ['^14.15.0 || >=16.10.0', '^12.20.0 || ^14.15.0 || >=16.10.0'])?.version).toBe('16.20.2');
    expect(chooseNode(runtimes, ['^18.13.0 || >=20.9.0', '^16.14.0 || >=18.10.0'])?.version).toBe('18.20.4');
    expect(chooseNode(runtimes, ['^20.19.0 || ^22.12.0 || >=24.0.0', '^18.19.1 || ^20.11.1 || >=22.0.0'])?.version).toBe('24.14.0');
    expect(chooseNode([{ version: '16.20.2', bin: '/a' }], ['>=20.19.0'])).toBeNull();
  });

  it('reads Karma results from its JSON reporter, and Jest/Vitest results from theirs', () => {
    const dir = mkdtempSync(join(tmpdir(), 'upgradepilot-js-'));
    writeFileSync(join(dir, 'karma.json'), JSON.stringify([{ id: 'Cart › adds', outcome: 'passed', message: null }, { id: 'Cart › totals', outcome: 'failed', message: 'Expected 2 to be 3.' }]));
    expect([...readTestResults('karma', join(dir, 'karma.json'), dir).values()].map((t) => [t.id, t.outcome])).toEqual([
      ['Cart › adds', 'passed'],
      ['Cart › totals', 'failed'],
    ]);
    writeFileSync(
      join(dir, 'jest.json'),
      JSON.stringify({ testResults: [{ name: join(dir, 'src/a.test.ts'), assertionResults: [{ fullName: 'a works', status: 'passed' }, { fullName: 'a later', status: 'todo' }] }] }),
    );
    expect([...readTestResults('jest', join(dir, 'jest.json'), dir).values()].map((t) => [t.id, t.outcome])).toEqual([
      ['src/a.test.ts › a works', 'passed'],
      ['src/a.test.ts › a later', 'skipped'],
    ]);
    expect(readTestResults('jest', join(dir, 'missing.json'), dir).size).toBe(0);
  });

  it('rejects a JS change that skips or focuses a test, or deletes a spec', () => {
    const diff = [
      '--- a/src/cart.spec.ts',
      '+++ b/src/cart.spec.ts',
      "+  xit('totals', () => {});",
      "+  it.only('adds', () => {});",
      '--- a/src/old.spec.ts',
      '+++ /dev/null',
    ].join('\n');
    expect(guardrailViolations(diff).map((v) => `${v.file}: ${v.reason}`)).toEqual([
      'src/cart.spec.ts: skips or focuses a test (xit)',
      'src/cart.spec.ts: skips or focuses a test (it.only)',
      'src/old.spec.ts: deletes a test file',
    ]);
  });
});

describe('Angular known fixes', () => {
  it('renames removed Material template APIs, only when the build names one', async () => {
    const { execFileSync } = await import('node:child_process');
    const { mkdirSync, readFileSync } = await import('node:fs');
    const { materialRenames } = await import('../src/upgrade/js/frameworks.js');
    const dir = mkdtempSync(join(tmpdir(), 'upgradepilot-ng-fix-'));
    mkdirSync(join(dir, 'src/app'), { recursive: true });
    writeFileSync(join(dir, 'src/app/note.component.html'), '<textarea matInput matTextareaAutosize matAutosizeMinRows="2"></textarea>\n');
    execFileSync('git', ['init', '-q'], { cwd: dir });
    execFileSync('git', ['add', '-A'], { cwd: dir });
    expect(materialRenames([{ file: 'src/a.ts', line: 1, code: 'TS2304', message: "Cannot find name 'x'.", package: null }], dir)).toEqual([]);
    const [fix] = materialRenames(
      [{ file: 'src/app/note.component.html', line: 1, code: 'NG8002', message: "Can't bind to 'matTextareaAutosize' since it isn't a known property of 'textarea'.", package: null }],
      dir,
    );
    expect(fix!.what).toBe('rename removed Angular Material template APIs (matTextareaAutosize → cdkTextareaAutosize)');
    expect(fix!.apply()).toBe(true);
    expect(readFileSync(join(dir, 'src/app/note.component.html'), 'utf8')).toBe('<textarea matInput cdkTextareaAutosize cdkAutosizeMinRows="2"></textarea>\n');
  });
});

describe('replacing a library with its maintained fork', () => {
  it('renames the dependency in package.json, keeping its section and formatting', async () => {
    const { replaceDependency } = await import('../src/upgrade/js/project.js');
    const text = '{\n  "dependencies": {\n    "ng-pick-datetime": "^7.0.0",\n    "rxjs": "~6.6.0"\n  }\n}\n';
    expect(replaceDependency(text, 'ng-pick-datetime', '@danielmoncada/angular-datetime-picker', '16.0.1')).toBe(
      '{\n  "dependencies": {\n    "@danielmoncada/angular-datetime-picker": "^16.0.1",\n    "rxjs": "~6.6.0"\n  }\n}\n',
    );
    expect(replaceDependency(text, 'left-pad', 'x', '1.0.0')).toBeNull();
  });

  it('rewrites module specifiers and style paths, and nothing that merely contains the name', async () => {
    const { rewriteSpecifiers } = await import('../src/upgrade/js/replacements.js');
    const source = [
      "import { OwlDateTimeModule } from 'ng-pick-datetime';",
      "import { OwlMomentDateTimeModule } from \"ng-pick-datetime/date-time/adapter/moment-adapter\";",
      "@import '~ng-pick-datetime/assets/style/picker.min.css';",
      '"node_modules/ng-pick-datetime/assets/style/picker.min.css",',
      "const label = 'my-ng-pick-datetime-wrapper';",
    ].join('\n');
    expect(rewriteSpecifiers(source, 'ng-pick-datetime', '@danielmoncada/angular-datetime-picker')).toBe(
      [
        "import { OwlDateTimeModule } from '@danielmoncada/angular-datetime-picker';",
        "import { OwlMomentDateTimeModule } from \"@danielmoncada/angular-datetime-picker/date-time/adapter/moment-adapter\";",
        "@import '~@danielmoncada/angular-datetime-picker/assets/style/picker.min.css';",
        '"node_modules/@danielmoncada/angular-datetime-picker/assets/style/picker.min.css",',
        "const label = 'my-ng-pick-datetime-wrapper';",
      ].join('\n'),
    );
    expect(rewriteSpecifiers('nothing here', 'ng-pick-datetime', 'x')).toBeNull();
  });
});

describe('entries ng update added for a package declared in the other section', () => {
  it('removes the added one, keeps everything else exactly, and leaves real duplicates alone', () => {
    const before = '{\n  "dependencies": {\n    "@angular/core": "^16.2.12",\n    "zone.js": "~0.13.3"\n  },\n  "devDependencies": {\n    "@angular/material": "^16.2.14",\n    "x": "1"\n  }\n}\n';
    const after = '{\n  "dependencies": {\n    "@angular/core": "^17.3.12",\n    "zone.js": "~0.14.10",\n    "@angular/material": "^16.2.0"\n  },\n  "devDependencies": {\n    "@angular/material": "^17.3.10",\n    "x": "1"\n  }\n}\n';
    const result = removeAddedDuplicates(before, after)!;
    expect(result.removed).toEqual(['@angular/material']);
    expect(result.text).toBe('{\n  "dependencies": {\n    "@angular/core": "^17.3.12",\n    "zone.js": "~0.14.10"\n  },\n  "devDependencies": {\n    "@angular/material": "^17.3.10",\n    "x": "1"\n  }\n}\n');
    expect(removeAddedDuplicates(after, after)).toBeNull();
    expect(removeAddedDuplicates(before, before)).toBeNull();
  });
});
