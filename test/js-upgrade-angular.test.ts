import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import type { Fixer } from '../src/upgrade/fixer.js';
import { planAngular } from '../src/upgrade/js/angular.js';
import { ANGULAR, frameworkLockstep, frameworkPeers } from '../src/upgrade/js/frameworks.js';
import { JS_REPORT_MD, runAngularUpgrade } from '../src/upgrade/js/loop.js';
import { readJsProject, setDependencyVersion } from '../src/upgrade/js/project.js';
import type { Packument, Registry } from '../src/upgrade/js/registry.js';
import type { Runner } from '../src/upgrade/js/run.js';

function gitIn(repo: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
}

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

const packument = (name: string, versions: Record<string, { peer?: Record<string, string>; node?: string; deprecated?: string }>): Packument => ({
  name,
  versions: Object.fromEntries(
    Object.entries(versions).map(([version, meta]) => [
      version,
      { version, ...(meta.peer ? { peerDependencies: meta.peer } : {}), ...(meta.node ? { engines: { node: meta.node } } : {}), ...(meta.deprecated ? { deprecated: meta.deprecated } : {}) },
    ]),
  ),
});

const REGISTRY: Record<string, Packument> = {
  '@angular/core': packument('@angular/core', {
    '16.2.0': { node: '^16.14.0 || >=18.10.0', peer: { rxjs: '^6.5.3 || ^7.4.0' } },
    '17.0.0-rc.1': { node: '>=18.13.0' },
    '17.3.0': { node: '^18.13.0 || >=20.9.0', peer: { rxjs: '^6.5.3 || ^7.4.0' } },
  }),
  // 2.0.0 is the lowest that admits 17, but breaks inside itself; 2.1.0 does not.
  'ngx-widget': packument('ngx-widget', {
    '1.0.0': { peer: { '@angular/core': '^16.0.0' } },
    '2.0.0': { peer: { '@angular/core': '^17.0.0' } },
    '2.1.0': { peer: { '@angular/core': '^17.0.0' } },
  }),
  'ngx-dead': packument('ngx-dead', { '1.0.0': { peer: { '@angular/core': '^16.0.0' } } }),
  // An open peer range that admits 17, on code that is View Engine; its fork is Ivy.
  'ng-inline-svg': packument('ng-inline-svg', { '10.1.0': { peer: { '@angular/core': '>=9.0.0' } } }),
  'ng-inline-svg-2': packument('ng-inline-svg-2', { '15.0.1': { peer: { '@angular/core': '>=14.0.2' } } }),
  lodash: packument('lodash', { '4.17.21': {} }),
  rxjs: packument('rxjs', { '6.6.7': {}, '7.8.1': {} }),
  // A chart library whose peer range still says rxjs 6.
  'ng-charts-old': packument('ng-charts-old', { '2.4.0': { peer: { rxjs: '^6.3.3' } } }),
  '@cal/angular': packument('@cal/angular', { '4.4.0': { peer: { '@angular/core': '^16.0.0' } }, '5.11.3': { peer: { '@angular/core': '^17.0.0' } } }),
  '@cal/core': packument('@cal/core', { '4.4.2': {}, '5.11.3': {}, '5.11.5': {} }),
  '@cal/daygrid': packument('@cal/daygrid', { '4.4.2': {}, '5.11.5': {} }),
};
const registry: Registry = async (name) => REGISTRY[name] ?? null;

let repo: string;

beforeEach(() => {
  process.env['GIT_AUTHOR_NAME'] = 'T';
  process.env['GIT_AUTHOR_EMAIL'] = 't@example.invalid';
  process.env['GIT_COMMITTER_NAME'] = 'T';
  process.env['GIT_COMMITTER_EMAIL'] = 't@example.invalid';
  repo = mkdtempSync(join(tmpdir(), 'upgradepilot-ng-'));
  gitIn(repo, ['init', '-q', '-b', 'main']);
  write(
    repo,
    'package.json',
    JSON.stringify(
      {
        name: 'app',
        dependencies: { '@angular/core': '~16.2.0', 'ngx-widget': '^1.0.0', 'ngx-dead': '1.0.0', lodash: '^4.17.21' },
        devDependencies: { '@angular/cli': '~16.2.0', jest: '^29.0.0' },
      },
      null,
      2,
    ) + '\n',
  );
  write(repo, 'src/app.ts', 'export const app = 1;\n');
  write(repo, 'src/app.spec.ts', "it('works', () => {});\n");
  write(repo, '.gitignore', 'node_modules/\n');
  write(repo, 'yarn.lock', '# yarn lockfile v1\n');
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-q', '-m', 'initial']);
  install(repo);
});

/** What `yarn install` would do here: node_modules follows package.json. */
function install(root: string): void {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string>>;
  for (const [name, range] of Object.entries({ ...manifest['dependencies'], ...manifest['devDependencies'] })) {
    const version = range.replace(/^[~^]/, '');
    const peers = REGISTRY[name]?.versions[version]?.peerDependencies;
    write(root, `node_modules/${name}/package.json`, JSON.stringify({ name, version, ...(peers && name.startsWith('ng-charts') ? { peerDependencies: peers } : {}) }));
  }
}

const installed = (root: string, name: string) => (JSON.parse(readFileSync(join(root, 'node_modules', name, 'package.json'), 'utf8')) as { version: string }).version;

/** ng update, install, ng build and jest, as far as this project needs them. */
const fakeRunner: Runner = async (command, label, env) => {
  const [program, ...args] = command;
  let log = '';
  let exitCode = 0;
  if (/[\\/]ng$/.test(program!) && args[0] === 'update' && !args.includes('--migrate-only') && (env['PATH'] ?? '').startsWith('/node16/')) {
    // A transitive dependency's engines range refuses this Node; ng update has already edited package.json.
    writeFileSync(join(repo, 'package.json'), readFileSync(join(repo, 'package.json'), 'utf8').replace('~16.2.0', '~17.3.0'));
    log = 'error @vendor/sdk@1.0.0: The engine "node" is incompatible with this module. Expected version ">=18.0.0". Got "16.20.2"\n✖ Packages installation failed, see above.';
    exitCode = 1;
  } else if (/[\\/]ng$/.test(program!) && args[0] === 'update' && !args.includes('--migrate-only')) {
    let text = readFileSync(join(repo, 'package.json'), 'utf8');
    text = setDependencyVersion(text, '@angular/core', '17.3.0')!;
    text = setDependencyVersion(text, '@angular/cli', '17.3.0')!;
    writeFileSync(join(repo, 'package.json'), text);
    install(repo);
    // A migration that leaves the source not compiling, as some do.
    writeFileSync(join(repo, 'src/app.ts'), 'export const app = BROKEN;\n');
    log = 'UPDATE package.json\n';
  } else if (program === 'yarn') {
    install(repo);
  } else if (/[\\/]ng$/.test(program!) && args[0] === 'build') {
    const errors: string[] = [];
    if (existsSync(join(repo, 'node_modules/ngx-widget')) && installed(repo, 'ngx-widget') === '2.0.0') {
      errors.push("Error: node_modules/ngx-widget/index.d.ts:1:1 - error TS2307: Cannot find module '@angular/core/src/r3'.");
    }
    if (readFileSync(join(repo, 'src/app.ts'), 'utf8').includes('BROKEN')) errors.push("Error: src/app.ts:1:20 - error TS2304: Cannot find name 'BROKEN'.");
    // View Engine code fails only once the compiler is the new one.
    const onNew = installed(repo, '@angular/core').startsWith('17.');
    if (onNew && existsSync(join(repo, 'src/app.module.ts')) && readFileSync(join(repo, 'src/app.module.ts'), 'utf8').includes("from 'ng-inline-svg'")) {
      errors.push("Error: src/app.module.ts:2:12 - error NG6002: 'InlineSVGModule' does not appear to be an NgModule class.");
    }
    if (onNew && existsSync(join(repo, 'src/picker.ts')) && existsSync(join(repo, 'node_modules/rxjs')) && installed(repo, 'rxjs').startsWith('6.')) {
      errors.push("./node_modules/ngx-widget/fesm2022/ngx-widget.mjs:10:4-10 - Error: export 'filter' (imported as 'filter') was not found in 'rxjs' (possible exports: Observable)");
    }
    log = errors.join('\n');
    exitCode = errors.length > 0 ? 1 : 0;
  } else if (/[\\/]jest$/.test(program!)) {
    const out = args.find((arg) => arg.startsWith('--outputFile='))!.slice('--outputFile='.length);
    const skipped = readFileSync(join(repo, 'src/app.spec.ts'), 'utf8').includes('xit(');
    writeFileSync(out, JSON.stringify({ testResults: [{ name: join(repo, 'src/app.spec.ts'), assertionResults: [{ fullName: 'works', status: skipped ? 'pending' : 'passed' }] }] }));
  }
  return { exitCode, timedOut: false, logPath: join(repo, `${label}.log`), log, seconds: 0 };
};

const runtimes = [{ version: '18.20.0', bin: '/nonexistent/bin' }];

describe('Angular upgrade plan', () => {
  it('moves the siblings of a scoped library with it, on its own version when they have it', async () => {
    const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    Object.assign(manifest.dependencies, { '@cal/angular': '4.4.0', '@cal/core': '^4.4.2', '@cal/daygrid': '^4.4.2' });
    writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest, null, 2));
    install(repo);
    const [hop] = (await planAngular(readJsProject(repo)!, 17, registry))!.hops;
    expect(hop!.companions.filter((c) => c.name.startsWith('@cal/')).map((c) => `${c.name} ${c.from} → ${c.to}`)).toEqual([
      '@cal/angular 4.4.0 → 5.11.3',
      '@cal/core 4.4.2 → 5.11.3',
      '@cal/daygrid 4.4.2 → 5.11.5',
    ]);
  });

  it('moves each library to the lowest release that admits the new Angular, and holds one that has none', async () => {
    const planned = (await planAngular(readJsProject(repo)!, 17, registry))!;
    expect(planned.facts).toEqual({ core: '16.2.0', major: 16 });
    expect(planned.hops).toHaveLength(1);
    const [hop] = planned.hops;
    expect(hop!.landing).toBe('17.3.0');
    expect(hop!.update).toEqual(['@angular/core@17', '@angular/cli@17']);
    expect(hop!.node).toEqual({ target: '^18.13.0 || >=20.9.0', current: '^16.14.0 || >=18.10.0' });
    expect(hop!.companions).toEqual([{ name: 'ngx-widget', from: '1.0.0', to: '2.0.0', alsoNeeds: [] }]);
    expect(hop!.held).toEqual([{ name: 'ngx-dead', version: '1.0.0', peer: '^16.0.0' }]);
  });
});

describe('Angular upgrade run', () => {
  it('runs ng update, moves libraries, fixes a library and the source, and keeps the tests green', async () => {
    const fixer: Fixer = {
      name: 'fake',
      attempt: async (request) => {
        expect(request.prompt).toContain("src/app.ts:1: TS2304 Cannot find name 'BROKEN'.");
        writeFileSync(join(repo, 'src/app.ts'), 'export const app = 1;\n');
        return { summary: 'Restored the constant the migration broke.', costUsd: 0.1, error: null };
      },
    };
    const report = await runAngularUpgrade({
      repoPath: repo,
      dir: repo,
      targetMajor: 17,
      registry,
      runtimes,
      runner: () => fakeRunner,
      fixer,
      maxBuilds: 10,
      maxMinutes: 10,
      attempts: 2,
      buildArgs: [],
    });

    expect(report.status).toBe('upgraded');
    expect(report.baseline).toEqual({ built: true, tests: 1, passed: 1 });
    const [hop] = report.hops;
    expect(hop!.status).toBe('green');
    expect(hop!.node).toBe('18.20.0');
    expect(hop!.steps.map((step) => [step.what, step.kept])).toEqual([
      ['ng update @angular/core@17 @angular/cli@17', true],
      ['move 1 library to releases that support Angular 17', true],
      ['move ngx-widget 2.0.0 → 2.1.0 (the build fails inside it)', true],
      ['AI fix for 1 build error(s) after Angular 17', true],
    ]);
    expect(installed(repo, 'ngx-widget')).toBe('2.1.0');
    expect(gitIn(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('upgradepilot/upgrade-angular-17');
    const md = readFileSync(join(repo, JS_REPORT_MD), 'utf8');
    expect(md).toContain('## Angular 16 → 17 (17.3.0): done');
    expect(md).toContain('ngx-dead 1.0.0 (its newest release asks for ^16.0.0)');
    expect(md).toContain("*the model's own account (inference):* Restored the constant the migration broke.");
    expect(report.costUsd).toBeCloseTo(0.1);
  });

  it('moves the hop to a Node a dependency accepts when the install refuses the first one', async () => {
    const fixer: Fixer = {
      name: 'fake',
      attempt: async () => {
        writeFileSync(join(repo, 'src/app.ts'), 'export const app = 1;\n');
        return { summary: 'ok', costUsd: null, error: null };
      },
    };
    const report = await runAngularUpgrade({
      repoPath: repo,
      dir: repo,
      targetMajor: 17,
      registry,
      runtimes: [
        { version: '16.20.2', bin: '/node16/bin' },
        { version: '18.20.0', bin: '/node18/bin' },
      ],
      runner: () => fakeRunner,
      fixer,
      maxBuilds: 10,
      maxMinutes: 10,
      attempts: 1,
      buildArgs: [],
    });
    expect(report.status).toBe('upgraded');
    expect(report.hops[0]!.node).toBe('18.20.0');
  });

  it('replaces a library the build fails inside with its maintained fork, when no release of it helps', async () => {
    const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    manifest.dependencies['ng-inline-svg'] = '^10.1.0';
    writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest, null, 2));
    write(repo, 'src/app.module.ts', "import { NgModule } from '@angular/core';\nimport { InlineSVGModule } from 'ng-inline-svg';\n");
    gitIn(repo, ['add', '-A']);
    gitIn(repo, ['commit', '-q', '-m', 'svg']);
    install(repo);
    const fixer: Fixer = {
      name: 'fake',
      attempt: async () => {
        writeFileSync(join(repo, 'src/app.ts'), 'export const app = 1;\n');
        return { summary: 'Restored the constant.', costUsd: 0, error: null };
      },
    };
    const report = await runAngularUpgrade({ repoPath: repo, dir: repo, targetMajor: 17, registry, runtimes, runner: () => fakeRunner, fixer, maxBuilds: 12, maxMinutes: 10, attempts: 2, buildArgs: [] });

    expect(report.status).toBe('upgraded');
    const kept = report.hops[0]!.steps.filter((step) => step.kept).map((step) => step.what);
    expect(kept).toContain('replace ng-inline-svg 10.1.0 with ng-inline-svg-2 15.0.1 (the build fails inside it; https://www.npmjs.com/package/ng-inline-svg-2 — "Formerly called ng-inline-svg", same InlineSVGModule)');
    expect(readFileSync(join(repo, 'src/app.module.ts'), 'utf8')).toContain("from 'ng-inline-svg-2'");
    expect(JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')).dependencies['ng-inline-svg-2']).toBe('^15.0.1');
  });

  it('says which installed package\'s peer range holds back the release a failing library needs', async () => {
    const manifest = JSON.parse(readFileSync(join(repo, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
    manifest.dependencies['rxjs'] = '~6.6.7';
    manifest.dependencies['ng-charts-old'] = '2.4.0';
    writeFileSync(join(repo, 'package.json'), JSON.stringify(manifest, null, 2));
    write(repo, 'src/picker.ts', 'export const picker = 1;\n');
    gitIn(repo, ['add', '-A']);
    gitIn(repo, ['commit', '-q', '-m', 'rxjs']);
    install(repo);
    const fixer: Fixer = {
      name: 'fake',
      attempt: async () => {
        writeFileSync(join(repo, 'src/app.ts'), 'export const app = 1;\n');
        return { summary: 'Restored the constant.', costUsd: 0, error: null };
      },
    };
    const report = await runAngularUpgrade({ repoPath: repo, dir: repo, targetMajor: 17, registry, runtimes, runner: () => fakeRunner, fixer, maxBuilds: 12, maxMinutes: 10, attempts: 2, buildArgs: [] });

    expect(report.status).toBe('stuck');
    expect(installed(repo, 'rxjs')).toBe('6.6.7');
    expect(report.hops[0]!.notes).toContain(
      'The build fails inside rxjs 6.6.7, and rxjs 7.8.1 is newer, but ng-charts-old asks for rxjs ^6.3.3. Moving or replacing ng-charts-old first lets rxjs move; overriding that peer range is a decision for you.',
    );
  });

  it('refuses to plan from node_modules another branch left behind', async () => {
    write(repo, 'node_modules/@angular/core/package.json', JSON.stringify({ name: '@angular/core', version: '17.3.0' }));
    await expect(
      runAngularUpgrade({ repoPath: repo, dir: repo, targetMajor: 17, registry, runtimes, runner: () => fakeRunner, fixer: null, maxBuilds: 1, maxMinutes: 1, attempts: 1, buildArgs: [] }),
    ).rejects.toThrow(/node_modules does not match package\.json: @angular\/core 17\.3\.0 is installed, package\.json asks for ~16\.2\.0/);
  });

  it('rejects an AI change that skips a test, and stops with what is left', async () => {
    const fixer: Fixer = {
      name: 'fake',
      attempt: async () => {
        writeFileSync(join(repo, 'src/app.ts'), 'export const app = 1;\n');
        writeFileSync(join(repo, 'src/app.spec.ts'), "xit('works', () => {});\n");
        return { summary: 'Fixed it.', costUsd: null, error: null };
      },
    };
    const report = await runAngularUpgrade({
      repoPath: repo,
      dir: repo,
      targetMajor: 17,
      registry,
      runtimes,
      runner: () => fakeRunner,
      fixer,
      maxBuilds: 10,
      maxMinutes: 10,
      attempts: 1,
      buildArgs: [],
    });
    expect(report.status).toBe('stuck');
    const [hop] = report.hops;
    expect(hop!.steps.at(-1)).toMatchObject({ kept: false, reason: 'breaks a rule: src/app.spec.ts skips or focuses a test (xit)' });
    expect(hop!.problems.map((problem) => problem.message)).toEqual(["Cannot find name 'BROKEN'."]);
    expect(readFileSync(join(repo, 'src/app.spec.ts'), 'utf8').replace(/\r\n/g, '\n')).toBe("it('works', () => {});\n");
  });
});

describe('the framework lockstep after ng update', () => {
  it('puts framework packages ng update moved past core back on core’s release, and leaves Material and the CLI alone', () => {
    const before = JSON.stringify(
      {
        dependencies: { '@angular/core': '^15.2.10', '@angular/common': '^16.2.12', '@angular/cdk': '^15.2.9', '@angular/fire': '^7.0.0' },
        devDependencies: { '@angular/compiler-cli': '^16.2.12', '@angular/cli': '^15.2.11', '@angular/language-service': '~15.2.10' },
      },
      null,
      2,
    );
    const result = frameworkLockstep(before, '15.2.10')!;
    expect(result.moved).toEqual(['@angular/common', '@angular/compiler-cli']);
    const after = JSON.parse(result.text);
    expect(after.dependencies['@angular/common']).toBe('^15.2.10');
    expect(after.devDependencies['@angular/compiler-cli']).toBe('^15.2.10');
    expect(after.devDependencies['@angular/language-service']).toBe('~15.2.10');
    expect(after.dependencies['@angular/fire']).toBe('^7.0.0');
    expect(frameworkLockstep(result.text, '15.2.10')).toBeNull();
  });
});

describe('the toolchain peers after ng update', () => {
  it('moves TypeScript into the range the installed compiler asks for, to the newest release it admits', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'upgradepilot-ng-peers-'));
    write(dir, 'node_modules/@angular/compiler-cli/package.json', JSON.stringify({ version: '15.2.10', peerDependencies: { '@angular/compiler': '15.2.10', typescript: '>=4.8.2 <5.0' } }));
    write(dir, 'node_modules/@angular-devkit/build-angular/package.json', JSON.stringify({ version: '15.2.11', peerDependencies: { typescript: '>=4.8.2 <5.0', karma: '^6.3.0' } }));
    write(dir, 'node_modules/typescript/package.json', JSON.stringify({ version: '5.1.6' }));
    write(dir, 'node_modules/karma/package.json', JSON.stringify({ version: '6.4.4' }));
    const manifest = JSON.stringify({ devDependencies: { typescript: '~5.1.6', karma: '~6.4.0' } }, null, 2);
    const typescript = packument('typescript', { '4.8.4': {}, '4.9.5': {}, '5.0.4': {}, '5.1.6': {} });
    const result = (await frameworkPeers(dir, manifest, async (name) => (name === 'typescript' ? typescript : null)))!;
    expect(JSON.parse(result.text).devDependencies).toEqual({ typescript: '~4.9.5', karma: '~6.4.0' });
    expect(result.moved).toEqual(['typescript 5.1.6 → 4.9.5 (>=4.8.2 <5.0)']);
  });
});

describe('a second entry ng update adds for a package in the other section', () => {
  it('is removed before install, so the range ng update moved is the one installed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-dup-'));
    const before = '{\n  "dependencies": {\n    "@angular/core": "^16.2.12"\n  },\n  "devDependencies": {\n    "@angular/material": "^16.2.14"\n  }\n}\n';
    writeFileSync(join(dir, 'package.json'), before);
    const installs: string[] = [];
    const result = await ANGULAR.update(
      { update: ['@angular/core@17'], landing: '17.3.12', to: 17 } as never,
      {
        dir,
        env: {},
        bin: (name) => name,
        run: async () => {
          writeFileSync(join(dir, 'package.json'), '{\n  "dependencies": {\n    "@angular/core": "^17.3.12",\n    "@angular/material": "^16.2.0"\n  },\n  "devDependencies": {\n    "@angular/material": "^17.3.10"\n  }\n}\n');
          return { exitCode: 0, log: '' } as never;
        },
        install: async (label) => {
          installs.push(readFileSync(join(dir, 'package.json'), 'utf8'));
          return { ok: true, log: label };
        },
        registry: { packument: async () => null } as never,
      },
    );
    expect(result.ok).toBe(true);
    expect(result.what).toContain('drop the second @angular/material entry it added in the other section');
    const after = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8'));
    expect(after.dependencies).toEqual({ '@angular/core': '^17.3.12' });
    expect(after.devDependencies).toEqual({ '@angular/material': '^17.3.10' });
    expect(installs.length).toBeGreaterThan(0);
  });
});

describe('a dropped connection during ng update', () => {
  it('runs ng update again instead of calling the hop failed', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'ng-net-'));
    writeFileSync(join(dir, 'package.json'), '{\n  "dependencies": {\n    "@angular/core": "^17.3.12"\n  }\n}\n');
    const labels: string[] = [];
    const result = await ANGULAR.update({ update: ['@angular/core@18'], landing: '18.2.14', to: 18 } as never, {
      dir,
      env: {},
      bin: (name) => name,
      run: async (_command, label) => {
        labels.push(label);
        if (labels.length === 1) return { exitCode: 1, log: '✖ Migration failed: request to https://registry.npmjs.org/x failed, reason: read EHOSTUNREACH' } as never;
        writeFileSync(join(dir, 'package.json'), '{\n  "dependencies": {\n    "@angular/core": "^18.2.14"\n  }\n}\n');
        return { exitCode: 0, log: '' } as never;
      },
      install: async (label) => ({ ok: true, log: label }),
      registry: { packument: async () => null } as never,
    });
    expect(result.ok).toBe(true);
    expect(labels).toEqual(['ng-update-18', 'ng-update-18-retry-1']);
  });
});
