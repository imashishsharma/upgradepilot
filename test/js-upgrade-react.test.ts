import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { REACT } from '../src/upgrade/js/frameworks.js';
import { runJsUpgrade } from '../src/upgrade/js/loop.js';
import { readJsProject } from '../src/upgrade/js/project.js';
import { planReact } from '../src/upgrade/js/react.js';
import type { Packument, Registry } from '../src/upgrade/js/registry.js';
import type { Runner } from '../src/upgrade/js/run.js';

function gitIn(repo: string, args: string[]): string {
  return execFileSync('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', '-c', 'commit.gpgsign=false', ...args], { cwd: repo, encoding: 'utf8' });
}

function write(root: string, path: string, text: string): void {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
}

const packument = (name: string, versions: Record<string, Record<string, string> | undefined>): Packument => ({
  name,
  versions: Object.fromEntries(Object.entries(versions).map(([version, peer]) => [version, { version, ...(peer ? { peerDependencies: peer } : {}) }])),
});

const REGISTRY: Record<string, Packument> = {
  react: packument('react', { '17.0.2': undefined, '18.3.1': undefined, '19.1.0': undefined }),
  'react-dom': packument('react-dom', { '17.0.2': { react: '17.0.2' }, '18.3.1': { react: '^18.3.1' }, '19.1.0': { react: '^19.1.0' } }),
  'react-widget': packument('react-widget', { '1.0.0': { react: '^16.8.0 || ^17.0.0' }, '2.0.0': { react: '^18.0.0' }, '3.0.0': { react: '^18.0.0 || ^19.0.0' } }),
  'react-scripts': packument('react-scripts', { '5.0.1': { react: '>= 16' } }),
};
const registry: Registry = async (name) => REGISTRY[name] ?? null;

let repo: string;

function install(root: string): void {
  const manifest = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')) as Record<string, Record<string, string>>;
  for (const [name, range] of Object.entries({ ...manifest['dependencies'], ...manifest['devDependencies'] })) {
    write(root, `node_modules/${name}/package.json`, JSON.stringify({ name, version: range.replace(/^[~^]/, '') }));
  }
}

beforeEach(() => {
  for (const key of ['GIT_AUTHOR_NAME', 'GIT_COMMITTER_NAME']) process.env[key] = 'T';
  for (const key of ['GIT_AUTHOR_EMAIL', 'GIT_COMMITTER_EMAIL']) process.env[key] = 't@example.invalid';
  repo = mkdtempSync(join(tmpdir(), 'upgradepilot-react-'));
  gitIn(repo, ['init', '-q', '-b', 'main']);
  write(
    repo,
    'package.json',
    JSON.stringify({ name: 'app', scripts: { build: 'react-scripts build' }, dependencies: { react: '^17.0.2', 'react-dom': '^17.0.2', 'react-widget': '^1.0.0', 'react-scripts': '5.0.1' } }, null, 2) + '\n',
  );
  write(repo, 'yarn.lock', '# yarn lockfile v1\n');
  write(repo, '.gitignore', 'node_modules/\n');
  write(repo, 'src/index.js', "import React from 'react';\nimport ReactDOM from 'react-dom';\nimport App from './App';\n\nReactDOM.render(<App />, document.getElementById('root'));\n");
  write(repo, 'src/App.js', 'export default function App() { return null; }\n');
  gitIn(repo, ['add', '-A']);
  gitIn(repo, ['commit', '-q', '-m', 'initial']);
  install(repo);
});

describe('React upgrade', () => {
  it('plans one major at a time: React and react-dom, its codemods, and libraries by their peer ranges', async () => {
    const planned = (await planReact(readJsProject(repo)!, 19, registry))!;
    expect(planned.facts.react).toBe('17.0.2');
    expect(planned.hops.map((hop) => [hop.to, hop.landing, hop.rootApi, hop.set.map((s) => `${s.name}@${s.to}`), hop.companions.map((c) => `${c.name}@${c.to}`)])).toEqual([
      [18, '18.3.1', true, ['react@18.3.1', 'react-dom@18.3.1'], ['react-widget@2.0.0']],
      [19, '19.1.0', false, ['react@19.1.0', 'react-dom@19.1.0'], ['react-widget@3.0.0']],
    ]);
    // No TypeScript here, so only the React 19 recipe, not the types codemods.
    expect(planned.hops[1]!.codemods.map((codemod) => codemod.command.slice(2, 4))).toEqual([['codemod@2.2.1', 'run']]);
  });

  it('moves React, rewrites the root API, moves the library, and keeps the tests green', async () => {
    const commands: string[] = [];
    const runner: Runner = async (command, label, env) => {
      commands.push(`${command.map((part) => part.replace(repo, '.')).join(' ')}${env['CI'] === 'false' ? ' [CI=false]' : ''}`);
      const [program, ...args] = command;
      let exitCode = 0;
      if (program === 'yarn' && args[0] === 'install') install(repo);
      if (program === 'yarn' && args[1] === 'build') exitCode = readFileSync(join(repo, 'src/index.js'), 'utf8').includes('ReactDOM.render') && readFileSync(join(repo, 'node_modules/react/package.json'), 'utf8').includes('18.') ? 1 : 0;
      if (/[\\/]react-scripts$/.test(program!) && args[0] === 'test') {
        const out = args.find((arg) => arg.startsWith('--outputFile='))!.slice('--outputFile='.length);
        writeFileSync(out, JSON.stringify({ testResults: [{ name: join(repo, 'src/App.test.js'), assertionResults: [{ fullName: 'renders', status: 'passed' }] }] }));
      }
      return { exitCode, timedOut: false, logPath: join(repo, `${label}.log`), log: '', seconds: 0 };
    };
    const report = await runJsUpgrade(REACT, {
      repoPath: repo,
      dir: repo,
      targetMajor: 18,
      registry,
      runtimes: [
        { version: '16.20.2', bin: '/n16' },
        { version: '20.11.0', bin: '/n20' },
      ],
      preferNode: '20.11.0',
      runner: () => runner,
      fixer: null,
      maxBuilds: 10,
      maxMinutes: 10,
      attempts: 0,
      buildArgs: [],
    });

    expect(report.status).toBe('upgraded');
    expect(report.title).toBe('React');
    expect(report.baseline).toEqual({ built: true, tests: 1, passed: 1 });
    expect(report.hops[0]!.node).toBe('20.11.0');
    expect(report.hops[0]!.steps.map((step) => [step.kept, step.reason])).toEqual([
      [true, 'React and its own packages on the new major; ReactDOM.render → createRoot in 1 file(s)'],
      [true, 'their peer ranges admit the new release'],
    ]);
    expect(readFileSync(join(repo, 'src/index.js'), 'utf8')).toContain("createRoot(document.getElementById('root')).render(<App />);");
    expect(commands).toContain('yarn run build [CI=false]');
    expect(gitIn(repo, ['rev-parse', '--abbrev-ref', 'HEAD']).trim()).toBe('upgradepilot/upgrade-react-18');
  });
});
