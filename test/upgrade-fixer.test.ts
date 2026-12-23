import { chmodSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { claudeCodeFixer, completeResult } from '../src/upgrade/fixer.js';

// The fake CLI is a POSIX shell script.
describe.skipIf(process.platform === 'win32')('the Claude Code fixer process', () => {
  it('recognises the complete JSON result', () => {
    expect(completeResult('{"type":"result","result":"done"}\n')).toBe(true);
    expect(completeResult('{"type":"result","result":"do')).toBe(false);
    expect(completeResult('{"type":"system"}')).toBe(false);
  });

  it('takes the answer and stops waiting when the CLI keeps running after giving it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'upgradepilot-fixer-'));
    const fake = join(dir, 'fake-claude');
    // Prints its result, then hangs as if a child process held stdout open.
    writeFileSync(
      fake,
      `#!/usr/bin/env node\nprocess.stdout.write(JSON.stringify({ type: 'result', result: 'Fixed it.', total_cost_usd: 0.1 }));\nsetTimeout(() => {}, 600000);\n`,
    );
    chmodSync(fake, 0o755);
    const fixer = claudeCodeFixer({ command: fake, maxBudgetUsd: 1, timeoutMs: 120000 });
    const started = Date.now();
    const result = await fixer.attempt({
      repoPath: dir,
      from: '2.7',
      to: '3.5',
      target: [],
      others: [],
      attempt: 1,
      logDir: dir,
      javaHome: dir,
      mavenArgs: [],
    } as never);
    expect(result).toMatchObject({ summary: 'Fixed it.', costUsd: 0.1, error: null });
    expect(Date.now() - started).toBeLessThan(30000);
  }, 60000);
});
