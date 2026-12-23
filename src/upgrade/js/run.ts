/**
 * Runs one command of a JS upgrade (install, ng update, build, tests) in the
 * project directory, on a chosen Node, logging everything to a file.
 */

import { spawn } from 'node:child_process';
import { createWriteStream, readFileSync } from 'node:fs';
import { join } from 'node:path';

export interface CommandResult {
  exitCode: number;
  timedOut: boolean;
  logPath: string;
  log: string;
  seconds: number;
}

/** `command` is argv; `label` names the log file. */
export type Runner = (command: string[], label: string, env: NodeJS.ProcessEnv) => Promise<CommandResult>;

export function createRunner(options: { dir: string; logDir: string; timeoutMs: number }): Runner {
  return (command, label, env) =>
    new Promise((resolvePromise) => {
      const logPath = join(options.logDir, `${label}.log`);
      const out = createWriteStream(logPath);
      out.write(`$ ${command.join(' ')}\n`);
      const started = Date.now();
      const [program, ...args] = command as [string, ...string[]];
      const child = spawn(program, args, {
        cwd: options.dir,
        // No prompts, no analytics, no colour codes in the log.
        env: { CI: 'true', ...env, NG_CLI_ANALYTICS: 'false', FORCE_COLOR: '0', NO_COLOR: '1', npm_config_yes: 'true' },
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: process.platform === 'win32',
        detached: process.platform !== 'win32',
      });
      child.stdout.pipe(out, { end: false });
      child.stderr.pipe(out, { end: false });
      let timedOut = false;
      const timer = setTimeout(() => {
        timedOut = true;
        try {
          if (child.pid !== undefined && process.platform !== 'win32') process.kill(-child.pid, 'SIGKILL');
          else child.kill('SIGKILL');
        } catch {
          // already gone
        }
      }, options.timeoutMs);
      let done = false;
      const finish = (code: number, extra = '') => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (extra) out.write(extra);
        out.end(() =>
          resolvePromise({ exitCode: code, timedOut, logPath, log: readFileSync(logPath, 'utf8'), seconds: Math.round((Date.now() - started) / 1000) }),
        );
      };
      child.on('error', (err) => finish(127, `\ncould not run ${program}: ${err.message}\n`));
      child.on('close', (code) => finish(code ?? 1));
    });
}
