import { describe, expect, it } from 'vitest';

import { attributeToLibraries, parseBuildOutput } from '../src/upgrade/js/build-output.js';

describe('JS build output', () => {
  it('reads TypeScript and Angular compiler errors from the webpack builder', () => {
    const log = [
      'Error: src/app/shop/cart.component.ts:12:5 - error TS2339: Property \'total\' does not exist on type \'Cart\'.',
      '',
      '12     this.total = 0;',
      '       ~~~~~',
      'Error: src/app/shop/cart.component.html:3:1 - error NG8001: \'app-price\' is not a known element:',
      'Error: node_modules/ngx-widgets/lib/widget.d.ts:4:21 - error TS2307: Cannot find module \'@angular/core/src/r3_symbols\'.',
    ].join('\n');
    expect(parseBuildOutput(log)).toEqual([
      { file: 'src/app/shop/cart.component.ts', line: 12, code: 'TS2339', message: "Property 'total' does not exist on type 'Cart'.", package: null },
      { file: 'src/app/shop/cart.component.html', line: 3, code: 'NG8001', message: "'app-price' is not a known element:", package: null },
      { file: 'node_modules/ngx-widgets/lib/widget.d.ts', line: 4, code: 'TS2307', message: "Cannot find module '@angular/core/src/r3_symbols'.", package: 'ngx-widgets' },
    ]);
  });

  it('reads the esbuild builder, where the location follows the message', () => {
    const log = [
      "✘ [ERROR] TS2339: Property 'total' does not exist on type 'Cart'. [plugin angular-compiler]",
      '',
      '    src/app/shop/cart.component.ts:12:5:',
      '      12 │     this.total = 0;',
      '         ╵          ~~~~~',
      '',
      '✘ [ERROR] Could not resolve "@scope/charts"',
      '',
      '    src/app/main.ts:3:20:',
    ].join('\n');
    expect(parseBuildOutput(log)).toEqual([
      { file: 'src/app/shop/cart.component.ts', line: 12, code: 'TS2339', message: "Property 'total' does not exist on type 'Cart'.", package: null },
      { file: 'src/app/main.ts', line: 3, code: 'module-not-found', message: 'Could not resolve "@scope/charts"', package: '@scope/charts' },
    ]);
  });

  it('reads a missing module, a Sass error, and a bare error with no file', () => {
    const log = [
      "./src/app/app.module.ts:7:0-52 - Error: Module not found: Error: Can't resolve 'ngx-old' in '/work/app/src/app'",
      './src/styles.scss - Error: Module build failed (from ./node_modules/sass-loader/dist/cjs.js):',
      "SassError: Can't find stylesheet to import.",
      '  ╷',
      "2 │ @import '~bootstrap/scss/bootstrap';",
      '  ╵',
      '  src/styles.scss 2:9  root stylesheet',
      'An unhandled exception occurred: Schema validation failed with the following errors:',
    ].join('\n');
    expect(parseBuildOutput(log)).toEqual([
      { file: 'src/app/app.module.ts', line: 7, code: 'module-not-found', message: "Can't resolve 'ngx-old'", package: 'ngx-old' },
      { file: 'src/styles.scss', line: 2, code: 'sass', message: "Can't find stylesheet to import.", package: null },
      { file: null, line: null, code: null, message: 'Schema validation failed with the following errors:', package: null },
    ]);
  });

  it('reports each error once, and finds nothing in a clean build', () => {
    const line = "Error: src/a.ts:1:1 - error TS2304: Cannot find name 'x'.";
    expect(parseBuildOutput(`${line}\n${line}\n`)).toHaveLength(1);
    expect(parseBuildOutput('Build at: 2026-01-01 - Hash: abc - Time: 2000ms\nWarning: bundle initial exceeded maximum budget.')).toEqual([]);
  });
});

describe('an export a library imports that its dependency does not have', () => {
  it('names the dependency lacking the export, once per export, so a release of it that has one is tried', () => {
    const log = [
      "./node_modules/@vendor/picker/fesm2022/vendor-picker.mjs:4193:46-52 - Error: export 'filter' (imported as 'filter') was not found in 'rxjs' (possible exports: ArgumentOutOfRangeError, AsyncSubject)",
      "./node_modules/@vendor/picker/fesm2022/vendor-picker.mjs:4197:46-52 - Error: export 'filter' (imported as 'filter') was not found in 'rxjs' (possible exports: ArgumentOutOfRangeError, AsyncSubject)",
      "./src/app/x.ts:3:0-20 - Error: export 'take' (imported as 'take$1') was not found in 'rxjs/operators' (possible exports: map)",
    ].join('\n');
    expect(parseBuildOutput(log)).toEqual([
      { file: 'node_modules/@vendor/picker/fesm2022/vendor-picker.mjs', line: 4193, code: 'missing-export', message: "export 'filter' was not found in 'rxjs'", package: 'rxjs' },
      { file: 'src/app/x.ts', line: 3, code: 'missing-export', message: "export 'take' was not found in 'rxjs/operators'", package: 'rxjs' },
    ]);
  });
});

describe('View Engine libraries under Angular 16', () => {
  it('names the library a symbol the compiler does not take as a module is imported from', () => {
    const source = [
      "import { NgModule } from '@angular/core';",
      "import { TranslateModule, TranslateLoader } from '@ngx-translate/core';",
      "import { BsDatepickerModule as Datepicker } from 'ngx-bootstrap/datepicker';",
      "import { LocalModule } from './local.module';",
    ].join('\n');
    const problem = (message: string) => ({ file: 'src/app/app.module.ts', line: 3, code: 'NG6002', message, package: null });
    const attributed = attributeToLibraries(
      [
        problem("'TranslateModule' does not appear to be an NgModule class."),
        problem("'Datepicker' does not appear to be an NgModule class."),
        problem("'LocalModule' does not appear to be an NgModule class."),
        problem('This import contains errors, which may affect components that depend on this NgModule.'),
      ],
      (file) => (file === 'src/app/app.module.ts' ? source : null),
    );
    expect(attributed.map((p) => p.package)).toEqual(['@ngx-translate/core', 'ngx-bootstrap', null, null]);
  });
});
