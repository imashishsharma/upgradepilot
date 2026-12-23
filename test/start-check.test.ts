import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { startsUp } from '../src/upgrade/start-check.js';

const dir = mkdtempSync(join(tmpdir(), 'upgradepilot-start-'));

// The commands below are POSIX shell; the feature runs whatever shell the platform has.
describe.skipIf(process.platform === 'win32')('start check', () => {
  it('passes when the URL answers while the application runs, and stops it', async () => {
    let calls = 0;
    const result = await startsUp({ command: 'sleep 30', url: 'http://localhost:1/health', timeoutMs: 20000 }, dir, process.env, join(dir, 'a.log'), async () => (++calls >= 2 ? 200 : null));
    expect(result).toMatchObject({ ok: true, reason: 'http://localhost:1/health answered 200' });
  });

  it('fails with the line it died on when the application exits first', async () => {
    const result = await startsUp(
      { command: "echo 'Caused by: java.lang.ClassCastException: NOPLoggerFactory'; exit 1", url: 'http://localhost:1/health', timeoutMs: 20000 },
      dir,
      process.env,
      join(dir, 'b.log'),
      async () => null,
    );
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('the start command exited (status 1) before http://localhost:1/health answered: Caused by: java.lang.ClassCastException: NOPLoggerFactory');
  });

  it('fails when the URL never answers in time', async () => {
    const result = await startsUp({ command: 'sleep 30', url: 'http://localhost:1/health', timeoutMs: 2500 }, dir, process.env, join(dir, 'c.log'), async () => 503);
    expect(result).toMatchObject({ ok: false, reason: 'http://localhost:1/health did not answer within 3 s' });
  });
});
