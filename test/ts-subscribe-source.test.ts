import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { subscribeSource } from '../extractors/typescript/src/angular.js';

/** The receiver of the first `.subscribe(...)` call in `code`. */
function receiverOf(code: string): { node: ts.Node; source: ts.SourceFile } {
  const source = ts.createSourceFile('x.ts', code, ts.ScriptTarget.Latest, true);
  let found: ts.Node | null = null;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'subscribe') {
      found = node.expression.expression;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return { node: found!, source };
}

const classify = (code: string) => {
  const { node, source } = receiverOf(code);
  return subscribeSource(node, source);
};

describe('what a subscription is made on, from syntax alone', () => {
  it('names the long-lived sources the framework defines', () => {
    expect(classify('this.router.events.subscribe(e => e)')).toEqual({ source: 'long-lived', via: 'this.router.events' });
    expect(classify('interval(1000).subscribe(t => t)')).toMatchObject({ source: 'long-lived' });
    expect(classify('fromEvent(window, "resize").subscribe(t => t)')).toMatchObject({ source: 'long-lived' });
    expect(classify('this.store.select(selectUser).subscribe(u => u)')).toMatchObject({ source: 'long-lived' });
    expect(classify('this.changed.asObservable().subscribe(u => u)')).toMatchObject({ source: 'long-lived' });
  });

  it('knows an HttpClient request completes and a route observable is closed by the router', () => {
    expect(classify('this.http.get("/api/orders").subscribe(o => o)')).toMatchObject({ source: 'completes' });
    expect(classify('this.activatedRoute.params.subscribe(p => p)')).toEqual({ source: 'router', via: 'this.activatedRoute.params' });
  });

  it('does not call a form the component owns long-lived, nor an event on its own element', () => {
    expect(classify('this.form.valueChanges.pipe(debounceTime(500)).subscribe(v => v)')).toEqual({});
    expect(classify('fromEvent(this.panel.nativeElement, "scroll").subscribe(e => e)')).toEqual({});
    expect(classify('fromEvent(window, "resize").subscribe(e => e)')).toEqual({ source: 'long-lived', via: 'fromEvent(window, …)' });
  });

  it('calls everything else unknown, rather than guess', () => {
    expect(classify('this.profileService.getCountryISDCodes().subscribe(r => r)')).toEqual({});
    expect(classify('this.timer$.subscribe(t => t)')).toEqual({});
  });
});
