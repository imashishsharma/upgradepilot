/**
 * Every test's outcome in a JS project — Karma, Jest or Vitest — keyed the
 * same way as the Java side's (test-reports.ts), so "a test that passed
 * before fails now" means the same thing for both.
 *
 * Karma has no machine-readable output by default. The project's own config
 * is wrapped, not edited: a config in the log directory loads it, then adds a
 * reporter that writes every spec's result as JSON, and runs headless once.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, sep } from 'node:path';

import type { TestResult } from '../test-reports.js';
import type { JsProject } from './project.js';

export type TestRunnerKind = 'karma' | 'jest' | 'vitest';

export function testRunnerOf(project: JsProject): TestRunnerKind | null {
  const has = (name: string) => project.dependencies.some((dep) => dep.name === name);
  if (has('vitest')) return 'vitest';
  // Create React App runs Jest inside react-scripts.
  if (has('jest') || has('@angular-builders/jest') || has('react-scripts')) return 'jest';
  if (has('karma') && ['karma.conf.js', 'karma.conf.cjs', 'src/karma.conf.js'].some((file) => existsSync(join(project.dir, file)))) return 'karma';
  return null;
}

export function karmaConfigPath(dir: string): string | null {
  return ['karma.conf.js', 'karma.conf.cjs', 'src/karma.conf.js'].map((file) => join(dir, file)).find((path) => existsSync(path)) ?? null;
}

/** A Karma config that loads the project's own and reports every spec to `out` as JSON. */
export function karmaWrapper(original: string, out: string): string {
  return `// Written by upgradepilot: the project's Karma config, plus a JSON reporter, headless and run once.
const original = require(${JSON.stringify(original)});
const fs = require('fs');
function UpgradePilotReporter(baseReporterDecorator) {
  baseReporterDecorator(this);
  const results = [];
  this.onSpecComplete = function (browser, spec) {
    results.push({
      id: spec.suite.concat([spec.description]).join(' › '),
      outcome: spec.skipped || spec.pending ? 'skipped' : spec.success ? 'passed' : 'failed',
      message: (spec.log && spec.log[0]) ? String(spec.log[0]).split('\\n')[0] : null,
    });
  };
  this.onRunComplete = function () {
    fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify(results));
  };
}
UpgradePilotReporter.$inject = ['baseReporterDecorator'];
module.exports = function (config) {
  original(config);
  config.set({
    plugins: (config.plugins || ['karma-*']).concat([{ 'reporter:upgradepilot': ['type', UpgradePilotReporter] }]),
    reporters: ['progress', 'upgradepilot'],
    browsers: ['UpgradePilotChromeHeadless'],
    customLaunchers: { UpgradePilotChromeHeadless: { base: 'ChromeHeadless', flags: ['--no-sandbox'] } },
    singleRun: true,
    autoWatch: false,
    restartOnFileChange: false,
  });
};
`;
}

/** The command that runs the tests once and writes their results to `out`. */
export function testCommand(project: JsProject, kind: TestRunnerKind, out: string, wrapperDir: string): string[] | null {
  const bin = (name: string) => join(project.dir, 'node_modules', '.bin', name);
  switch (kind) {
    case 'karma': {
      const original = karmaConfigPath(project.dir);
      if (original === null) return null;
      const wrapper = join(wrapperDir, 'karma.upgradepilot.cjs');
      writeFileSync(wrapper, karmaWrapper(original, out));
      return [bin('ng'), 'test', '--watch=false', `--karma-config=${wrapper}`];
    }
    case 'jest':
      return project.dependencies.some((dep) => dep.name === 'jest') || !project.dependencies.some((dep) => dep.name === 'react-scripts')
        ? [bin('jest'), '--ci', '--json', `--outputFile=${out}`]
        : [bin('react-scripts'), 'test', '--watchAll=false', '--ci', '--json', `--outputFile=${out}`];
    case 'vitest':
      return [bin('vitest'), 'run', '--reporter=json', `--outputFile=${out}`];
  }
}

/** Read what a run wrote to `out`; an empty map when it wrote nothing (the tests did not run). */
export function readTestResults(kind: TestRunnerKind, out: string, projectDir: string): Map<string, TestResult> {
  const results = new Map<string, TestResult>();
  if (!existsSync(out)) return results;
  let parsed: unknown;
  try {
    parsed = JSON.parse(readFileSync(out, 'utf8'));
  } catch {
    return results;
  }
  // Test identity is compared across runs and machines: always forward slashes.
  const posix = (path: string) => path.split(sep).join('/');
  const report = posix(relative(projectDir, out));
  if (kind === 'karma') {
    for (const spec of parsed as { id: string; outcome: TestResult['outcome']; message: string | null }[]) {
      results.set(spec.id, { id: spec.id, outcome: spec.outcome, message: spec.message, report });
    }
    return results;
  }
  // Jest's --json and Vitest's json reporter share this shape.
  const files = (parsed as { testResults?: { name: string; assertionResults?: { fullName: string; status: string; failureMessages?: string[] }[] }[] }).testResults ?? [];
  for (const file of files) {
    const path = posix(relative(projectDir, file.name));
    for (const assertion of file.assertionResults ?? []) {
      const id = `${path} › ${assertion.fullName}`;
      const outcome = assertion.status === 'passed' ? 'passed' : assertion.status === 'failed' ? 'failed' : 'skipped';
      results.set(id, { id, outcome, message: assertion.failureMessages?.[0]?.split('\n')[0] ?? null, report });
    }
  }
  return results;
}
