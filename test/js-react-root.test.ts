import { describe, expect, it } from 'vitest';

import { toCreateRoot } from '../src/upgrade/js/react-root.js';

describe('React 18 root API', () => {
  it('turns ReactDOM.render into createRoot, keeping multi-line JSX, and drops the unused import', () => {
    const source = [
      "import React from 'react';",
      "import ReactDOM from 'react-dom';",
      "import App from './App';",
      '',
      'ReactDOM.render(',
      '  <React.StrictMode>',
      '    <App />',
      '  </React.StrictMode>,',
      "  document.getElementById('root')",
      ');',
      '',
    ].join('\n');
    expect(toCreateRoot(source, 'index.jsx')).toBe(
      [
        "import React from 'react';",
        "import { createRoot } from 'react-dom/client';",
        "import App from './App';",
        '',
        "createRoot(document.getElementById('root')).render(",
        '  <React.StrictMode>',
        '    <App />',
        '  </React.StrictMode>',
        ');',
        '',
      ].join('\n'),
    );
  });

  it('asserts the container in TypeScript, handles a named render and hydrate, and keeps other react-dom uses', () => {
    const source = [
      "import { render, hydrate, createPortal } from 'react-dom';",
      "render(<App />, document.getElementById('root'));",
      "hydrate(<Other />, document.getElementById('ssr'));",
      'export const portal = createPortal;',
    ].join('\n');
    expect(toCreateRoot(source, 'main.tsx')).toBe(
      [
        "import { createRoot, hydrateRoot } from 'react-dom/client';",
        "import { createPortal } from 'react-dom';",
        "createRoot(document.getElementById('root')!).render(<App />);",
        "hydrateRoot(document.getElementById('ssr')!, <Other />);",
        'export const portal = createPortal;',
      ].join('\n'),
    );
  });

  it('leaves a file alone that does not call the legacy root API, or passes a callback it cannot keep', () => {
    expect(toCreateRoot("import { createRoot } from 'react-dom/client';\n", 'a.tsx')).toBeNull();
    expect(toCreateRoot("import ReactDOM from 'react-dom';\nReactDOM.render(<App />, el, () => done());\n", 'a.jsx')).toBeNull();
  });
});
