/**
 * React 18's root API: `ReactDOM.render(el, container)` becomes
 * `createRoot(container).render(el)`, and `hydrate` becomes `hydrateRoot`.
 * Read with the TypeScript parser, so multi-line JSX and aliased imports are
 * found exactly. A call with a third argument (a callback) is left alone:
 * createRoot has no equivalent, and moving it to an effect changes timing.
 */

import ts from 'typescript';

export function toCreateRoot(source: string, fileName: string): string | null {
  const kind = /\.tsx$/.test(fileName) ? ts.ScriptKind.TSX : /\.ts$/.test(fileName) ? ts.ScriptKind.TS : ts.ScriptKind.JSX;
  const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
  const typescript = kind !== ts.ScriptKind.JSX;

  // How react-dom is imported here: a default or namespace name, and named render/hydrate.
  let importDecl: ts.ImportDeclaration | null = null;
  let namespace: string | null = null;
  const named = new Map<string, 'render' | 'hydrate'>();
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier) || statement.moduleSpecifier.text !== 'react-dom') continue;
    importDecl = statement;
    const clause = statement.importClause;
    if (clause?.name) namespace = clause.name.text;
    if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) namespace = clause.namedBindings.name.text;
    if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
      for (const element of clause.namedBindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (imported === 'render' || imported === 'hydrate') named.set(element.name.text, imported);
      }
    }
  }
  if (importDecl === null) return null;

  const edits: Array<{ start: number; end: number; text: string }> = [];
  const used = new Set<'createRoot' | 'hydrateRoot'>();
  let refused = false;
  let otherNamespaceUse = false;
  const text = (node: ts.Node) => source.slice(node.getStart(file), node.getEnd());

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      let which: 'render' | 'hydrate' | null = null;
      if (ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression) && callee.expression.text === namespace) {
        if (callee.name.text === 'render' || callee.name.text === 'hydrate') which = callee.name.text;
      } else if (ts.isIdentifier(callee) && named.has(callee.text)) {
        which = named.get(callee.text)!;
      }
      if (which !== null) {
        const [element, container, ...rest] = node.arguments;
        if (element === undefined || container === undefined || rest.length > 0) {
          refused = true;
          return;
        }
        const target = `${text(container)}${typescript && !ts.isNonNullExpression(container) ? '!' : ''}`;
        // Keep the line breaks the call had around its JSX argument.
        const between = source.slice(node.arguments.pos, element.getStart(file));
        const after = source.slice(element.getEnd(), container.getStart(file)).replace(/^,/, '').replace(/\S/g, '');
        const elementText = text(element);
        const close = /\n/.test(between) ? `\n` : '';
        edits.push({
          start: node.getStart(file),
          end: node.getEnd(),
          text:
            which === 'render'
              ? `createRoot(${target}).render(${between}${elementText}${close})`
              : `hydrateRoot(${target}, ${elementText})`,
        });
        void after;
        used.add(which === 'render' ? 'createRoot' : 'hydrateRoot');
        return;
      }
    }
    if (ts.isIdentifier(node) && node.text === namespace && !ts.isImportClause(node.parent) && !ts.isNamespaceImport(node.parent)) otherNamespaceUse = true;
    ts.forEachChild(node, visit);
  };
  for (const statement of file.statements) if (statement !== importDecl) visit(statement);
  if (refused || edits.length === 0) return null;

  // The react-dom import keeps whatever else it brought in.
  const clientImport = `import { ${[...used].sort().join(', ')} } from 'react-dom/client';`;
  const clause = importDecl.importClause!;
  const keptNamed =
    clause.namedBindings && ts.isNamedImports(clause.namedBindings)
      ? clause.namedBindings.elements.filter((element) => !named.has(element.name.text)).map((element) => text(element))
      : [];
  const keepDefault = clause.name !== undefined && otherNamespaceUse;
  const keepNamespace = clause.namedBindings !== undefined && ts.isNamespaceImport(clause.namedBindings) && otherNamespaceUse;
  const parts = [
    ...(keepDefault ? [clause.name!.text] : []),
    ...(keepNamespace ? [`* as ${namespace}`] : []),
    ...(keptNamed.length > 0 ? [`{ ${keptNamed.join(', ')} }`] : []),
  ];
  const replacement = parts.length > 0 ? `${clientImport}\nimport ${parts.join(', ')} from 'react-dom';` : clientImport;
  edits.push({ start: importDecl.getStart(file), end: importDecl.getEnd(), text: replacement });

  let out = source;
  for (const edit of edits.sort((a, b) => b.start - a.start)) out = out.slice(0, edit.start) + edit.text + out.slice(edit.end);
  return out;
}
