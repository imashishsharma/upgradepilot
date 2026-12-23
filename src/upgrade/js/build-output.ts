/**
 * Errors read from a JS build's output: the Angular CLI's webpack and esbuild
 * builders, plain tsc, webpack, Vite and Sass. Each problem carries the file
 * and line the tool named; a file inside node_modules names its package,
 * because there the fix is a different version of that library, not an edit.
 */

export interface Problem {
  file: string | null;
  line: number | null;
  /** TS2339, NG8001, `module-not-found`, `sass`, or null. */
  code: string | null;
  message: string;
  /** The package the file belongs to (node_modules), or the bare module that could not be resolved. */
  package: string | null;
}

const PACKAGE_IN_PATH = /node_modules\/((?:@[^/]+\/)?[^/]+)\//;

function packageOfPath(file: string): string | null {
  return PACKAGE_IN_PATH.exec(file)?.[1] ?? null;
}

/** 'lodash/fp' → lodash, '@scope/x/y' → @scope/x, './local' → null. */
function packageOfSpecifier(specifier: string): string | null {
  if (specifier.startsWith('.') || specifier.startsWith('/')) return null;
  const parts = specifier.replace(/^~/, '').split('/');
  return specifier.replace(/^~/, '').startsWith('@') ? parts.slice(0, 2).join('/') : (parts[0] ?? null);
}

function clean(path: string): string {
  return path.replace(/^\.\//, '');
}

const FILE = String.raw`((?:\.\/)?[\w@.\-/\\]+\.(?:ts|tsx|js|jsx|mjs|cjs|html|scss|sass|css|less|vue|json))`;

export function parseBuildOutput(log: string): Problem[] {
  const problems: Problem[] = [];
  const seen = new Set<string>();
  const add = (problem: Problem) => {
    const key = `${problem.file}:${problem.line}:${problem.code}:${problem.message}`;
    if (seen.has(key)) return;
    seen.add(key);
    problems.push(problem);
  };
  const lines = log.replace(/\x1b\[[0-9;]*m/g, '').split('\n');

  for (let i = 0; i < lines.length; i += 1) {
    const text = lines[i] as string;

    // webpack builder / tsc: "Error: src/x.ts:12:5 - error TS2339: msg" or "src/x.ts(12,5): error TS2339: msg"
    const located = new RegExp(String.raw`^(?:Error:\s+)?${FILE}(?::(\d+):\d+\s+-|\((\d+),\d+\):)\s+error\s+((?:TS|NG)\d+):\s*(.*)$`).exec(text);
    if (located) {
      const file = clean(located[1] as string);
      add({ file, line: Number(located[2] ?? located[3]), code: located[4] as string, message: (located[5] as string).trim(), package: packageOfPath(file) });
      continue;
    }

    // webpack: "./src/x.ts:7:0-52 - Error: Module not found: Error: Can't resolve 'y' in '...'"
    const notFound = new RegExp(String.raw`^${FILE}(?::(\d+):[\d-]+)?\s+-\s+Error: Module not found: Error: (Can't resolve '([^']+)')`).exec(text);
    if (notFound) {
      const file = clean(notFound[1] as string);
      add({ file, line: notFound[2] ? Number(notFound[2]) : null, code: 'module-not-found', message: notFound[3] as string, package: packageOfSpecifier(notFound[4] as string) });
      continue;
    }

    // webpack: "./node_modules/a/x.mjs:4193:46-52 - Error: export 'filter' (imported as 'filter') was not found in 'rxjs'".
    // The module lacking the export is the one to move (rxjs 6 has no operators at its root), once per export.
    const missing = new RegExp(String.raw`^${FILE}(?::(\d+):[\d-]+)?\s+-\s+(?:Error|Warning): export '([^']+)' \(imported as '[^']+'\) was not found in '([^']+)'`).exec(text);
    if (missing) {
      const message = `export '${missing[3]}' was not found in '${missing[4]}'`;
      if (!problems.some((problem) => problem.code === 'missing-export' && problem.message === message)) {
        add({ file: clean(missing[1] as string), line: missing[2] ? Number(missing[2]) : null, code: 'missing-export', message, package: packageOfSpecifier(missing[4] as string) });
      }
      continue;
    }

    // Sass: the message on the next "SassError:" line, the location on a "  file L:C  root stylesheet" line.
    if (/^\S.*\s-\sError: Module build failed .*sass-loader/.test(text)) {
      const sassError = lines.slice(i + 1, i + 4).find((next) => next.startsWith('SassError:'));
      const where = lines
        .slice(i + 1, i + 16)
        .map((next) => new RegExp(String.raw`^\s+${FILE} (\d+):\d+\s`).exec(next))
        .find((match) => match !== null);
      if (sassError) {
        add({
          file: where ? clean(where[1] as string) : clean(text.split(' - ')[0] as string),
          line: where ? Number(where[2]) : null,
          code: 'sass',
          message: sassError.replace(/^SassError:\s*/, '').trim(),
          package: null,
        });
        continue;
      }
    }

    // esbuild: "✘ [ERROR] TS2339: msg [plugin angular-compiler]", the location a few lines on.
    const esbuild = /^(?:✘|X)\s+\[ERROR\]\s+(?:((?:TS|NG)\d+):\s+)?(.*?)(?:\s+\[plugin [^\]]+\])?\s*$/.exec(text);
    if (esbuild) {
      const where = lines
        .slice(i + 1, i + 5)
        .map((next) => new RegExp(String.raw`^\s+${FILE}:(\d+):\d+:\s*$`).exec(next))
        .find((match) => match !== null);
      const message = (esbuild[2] as string).trim();
      const unresolved = /^Could not resolve "([^"]+)"/.exec(message);
      const file = where ? clean(where[1] as string) : null;
      add({
        file,
        line: where ? Number(where[2]) : null,
        code: esbuild[1] ?? (unresolved ? 'module-not-found' : null),
        message,
        package: file !== null && packageOfPath(file) !== null ? packageOfPath(file) : unresolved ? packageOfSpecifier(unresolved[1] as string) : null,
      });
      continue;
    }

    // The CLI's own failures carry no file.
    const bare = /^(?:An unhandled exception occurred|Error):\s+(.+)$/.exec(text);
    if (bare && !/^Error: Module /.test(text)) add({ file: null, line: null, code: null, message: (bare[1] as string).trim(), package: null });
  }
  return problems;
}

/**
 * Angular 16 dropped ngcc, so a library still published as View Engine is no
 * longer a module to the compiler: `'TranslateModule' does not appear to be an
 * NgModule class`, reported at the app's own import. The fix is that library's
 * Ivy release, not an edit: name the package the symbol is imported from.
 */
export function attributeToLibraries(problems: Problem[], read: (file: string) => string | null): Problem[] {
  const sources = new Map<string, string | null>();
  return problems.map((problem) => {
    if (problem.package !== null || problem.file === null) return problem;
    const symbol = /^'(\w+)' does not appear to be an? (?:NgModule|Angular \w+|directive|component|pipe) class/.exec(problem.message)?.[1];
    if (symbol === undefined) return problem;
    if (!sources.has(problem.file)) sources.set(problem.file, read(problem.file));
    const source = sources.get(problem.file);
    if (source == null) return problem;
    for (const match of source.matchAll(/import\s*\{([^}]*)\}\s*from\s*['"]([^'"]+)['"]/g)) {
      const names = (match[1] as string).split(',').map((name) => name.trim().split(/\s+as\s+/).pop());
      if (!names.includes(symbol)) continue;
      const library = packageOfSpecifier(match[2] as string);
      return library === null ? problem : { ...problem, package: library };
    }
    return problem;
  });
}
