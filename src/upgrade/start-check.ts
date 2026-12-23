/**
 * Does the application still start? A green build and green tests did not
 * catch three fixes that stopped a real application from starting (a logging
 * binding, a web-server module left behind). This runs the command a person
 * would use to start it, waits until a URL answers, and stops it again.
 *
 * Opt-in: only the project knows how it starts locally (a profile, a local
 * database). Without it, reports say that start-up was not checked.
 */

import { spawn } from 'node:child_process';
import { createWriteStream, readFileSync } from 'node:fs';

export interface StartCheck {
  /** A shell command, run in the project directory. */
  command: string;
  /** Polled until it answers with a status below 500. */
  url: string;
  timeoutMs: number;
}

export interface StartResult {
  ok: boolean;
  /** Why not, for the report: the process exited, or the URL never answered. */
  reason: string;
  seconds: number;
}

export type Probe = (url: string) => Promise<number | null>;

const httpProbe: Probe = async (url) => {
  try {
    const response = await fetch(url, { signal: AbortSignal.timeout(5000) });
    return response.status;
  } catch {
    return null;
  }
};

export function startsUp(check: StartCheck, cwd: string, env: NodeJS.ProcessEnv, logPath: string, probe: Probe = httpProbe): Promise<StartResult> {
  return new Promise((resolvePromise) => {
    const started = Date.now();
    const out = createWriteStream(logPath);
    const child = spawn(check.command, { cwd, env, shell: true, detached: process.platform !== 'win32', stdio: ['ignore', 'pipe', 'pipe'] });
    child.stdout.pipe(out, { end: false });
    child.stderr.pipe(out, { end: false });
    let done = false;
    const stop = () => {
      try {
        if (child.pid !== undefined && process.platform !== 'win32') process.kill(-child.pid, 'SIGTERM');
        else child.kill('SIGTERM');
      } catch {
        // already gone
      }
      // Whatever ignores SIGTERM goes a few seconds later.
      setTimeout(() => {
        try {
          if (child.pid !== undefined && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
        } catch {
          // gone
        }
      }, 5000).unref();
    };
    const finish = (ok: boolean, reason: string) => {
      if (done) return;
      done = true;
      clearInterval(poll);
      clearTimeout(timer);
      stop();
      out.end();
      resolvePromise({ ok, reason, seconds: Math.round((Date.now() - started) / 1000) });
    };
    child.on('exit', (code) => {
      // Give the log a moment to flush, then say what it ended on.
      setTimeout(() => finish(false, `the start command exited (status ${code}) before ${check.url} answered${lastLine(logPath)}`), 200);
    });
    const poll = setInterval(async () => {
      const status = await probe(check.url);
      if (status !== null && status < 500) finish(true, `${check.url} answered ${status}`);
    }, 2000);
    const timer = setTimeout(() => finish(false, `${check.url} did not answer within ${Math.round(check.timeoutMs / 1000)} s${lastLine(logPath)}`), check.timeoutMs);
  });
}

/** The line a failed start most likely died on: the last "Caused by", "Error" or "FAILED". */
function lastLine(logPath: string): string {
  try {
    const lines = readFileSync(logPath, 'utf8').split('\n').filter((line) => /Caused by|Error|FAILED|Exception/.test(line));
    const line = lines.at(-1)?.trim();
    return line ? `: ${line.slice(0, 240)}` : '';
  } catch {
    return '';
  }
}
