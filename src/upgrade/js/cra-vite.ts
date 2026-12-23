/**
 * Create React App → Vite: the edits, each a pure function of one file's
 * text, chosen to keep what the application does unchanged — ADR-0051.
 * The build output stays in build/, the dev server on port 3000, and
 * REACT_APP_ variables keep their names (Vite reads them through
 * import.meta.env with envPrefix), so deploy scripts and .env files are
 * untouched.
 */

/** public/index.html → index.html: %PUBLIC_URL% gone, the entry loaded as a module. */
export function craIndexHtml(html: string, entry: string): string {
  const withoutPublicUrl = html.replace(/%PUBLIC_URL%\/?/g, '/');
  const script = `<script type="module" src="/${entry}"></script>`;
  if (withoutPublicUrl.includes(script)) return withoutPublicUrl;
  return withoutPublicUrl.replace(/\s*<\/body>/i, `\n${script}\n</body>`);
}

/** `process.env.REACT_APP_X` → `import.meta.env.REACT_APP_X`; NODE_ENV stays (Vite defines it). Null when nothing changes. */
export function craEnvToVite(source: string): string | null {
  const next = source.replace(/\bprocess\.env\.(REACT_APP_\w+)/g, 'import.meta.env.$1');
  return next === source ? null : next;
}

/** react-scripts commands → Vite and Vitest; `eject` has no meaning after. */
export function craScripts(scripts: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [name, command] of Object.entries(scripts)) {
    if (/\breact-scripts eject\b/.test(command)) continue;
    out[name] = command
      .replace(/\breact-scripts start\b/, 'vite')
      .replace(/\breact-scripts build\b/, 'vite build')
      .replace(/\breact-scripts test\b(\s+--watchAll=false)?/, 'vitest');
  }
  return out;
}

/** `setupFiles`: the Vitest shim first, then CRA's own src/setupTests (jest-dom matchers and the like). */
export function viteConfig(options: { jsxInJs: boolean; svgr: boolean; tests: boolean; setupFiles?: string[] }): string {
  const lines = [
    "import { defineConfig } from 'vite';",
    "import react from '@vitejs/plugin-react';",
    ...(options.svgr ? ["import svgr from 'vite-plugin-svgr';"] : []),
    '',
    '// Migrated from Create React App by upgradepilot: same output folder, port and env prefix.',
    'export default defineConfig({',
    `  plugins: [react()${options.svgr ? ", svgr({ svgrOptions: { exportType: 'named' }, include: '**/*.svg' })" : ''}],`,
    "  envPrefix: 'REACT_APP_',",
    "  build: { outDir: 'build' },",
    '  server: { port: 3000 },',
  ];
  if (options.jsxInJs) {
    // CRA compiles JSX in .js files; Vite only in .jsx unless told.
    lines.push(
      "  esbuild: { loader: 'jsx', include: /src\\/.*\\.jsx?$/, exclude: [] },",
      "  optimizeDeps: { esbuildOptions: { loader: { '.js': 'jsx' } } },",
    );
  }
  if (options.tests) {
    const setup = ['./src/setupTests.vitest.ts', ...(options.setupFiles ?? [])].map((file) => `'${file}'`).join(', ');
    lines.push(`  test: { globals: true, environment: 'jsdom', setupFiles: [${setup}], css: true },`);
  }
  lines.push('});', '');
  return lines.join('\n');
}

/** Tests written for Jest under CRA: `jest.fn()` and friends work through Vitest's `vi`. */
export const VITEST_SETUP = `// Written by upgradepilot for the Create React App → Vite migration.
import { vi } from 'vitest';

// CRA's tests call jest.fn(), jest.spyOn(), jest.mock(): Vitest's vi has the same shape.
(globalThis as unknown as { jest: typeof vi }).jest = vi;
`;
