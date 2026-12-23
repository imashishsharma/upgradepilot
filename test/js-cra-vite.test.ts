import { describe, expect, it } from 'vitest';

import { craEnvToVite, craIndexHtml, craScripts, viteConfig } from '../src/upgrade/js/cra-vite.js';

describe('Create React App → Vite', () => {
  it('moves index.html to the root with a module entry, and drops %PUBLIC_URL%', () => {
    const html = [
      '<!DOCTYPE html><html><head>',
      '<link rel="icon" href="%PUBLIC_URL%/favicon.ico" />',
      '<link rel="manifest" href="%PUBLIC_URL%/manifest.json" />',
      '</head><body><div id="root"></div></body></html>',
    ].join('\n');
    const next = craIndexHtml(html, 'src/index.tsx');
    expect(next).toContain('href="/favicon.ico"');
    expect(next).not.toContain('%PUBLIC_URL%');
    expect(next).toContain('<script type="module" src="/src/index.tsx"></script>\n</body>');
  });

  it('reads REACT_APP_ variables through import.meta.env, keeping their names', () => {
    expect(craEnvToVite('const url = process.env.REACT_APP_API_URL;\nif (process.env.NODE_ENV === "production") {}')).toBe(
      'const url = import.meta.env.REACT_APP_API_URL;\nif (process.env.NODE_ENV === "production") {}',
    );
    expect(craEnvToVite('const x = 1;')).toBeNull();
  });

  it('swaps the react-scripts commands and keeps the rest', () => {
    expect(craScripts({ start: 'react-scripts start', build: 'react-scripts build', test: 'react-scripts test', eject: 'react-scripts eject', lint: 'eslint src' })).toEqual({
      start: 'vite',
      build: 'vite build',
      test: 'vitest',
      lint: 'eslint src',
    });
  });

  it('writes a config that keeps CRA behaviour: build/ output, port 3000, JSX in .js, REACT_APP_ prefix', () => {
    const config = viteConfig({ jsxInJs: true, svgr: true, tests: true });
    expect(config).toContain("import react from '@vitejs/plugin-react';");
    expect(config).toContain("import svgr from 'vite-plugin-svgr';");
    expect(config).toContain("envPrefix: 'REACT_APP_'");
    expect(config).toContain("build: { outDir: 'build' }");
    expect(config).toContain('server: { port: 3000 }');
    expect(config).toContain("loader: { '.js': 'jsx' }");
    expect(config).toContain("environment: 'jsdom'");
  });
});
