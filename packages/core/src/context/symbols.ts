import ts from 'typescript';

export interface SymbolRange {
  name: string;
  kind: 'function' | 'class';
  startLine: number;
  endLine: number;
}
export interface ImportReference {
  specifier: string;
  bindings: Array<{ local: string; imported: string }>;
}
export interface SourceAnalysis {
  supported: boolean;
  symbols: SymbolRange[];
  imports: ImportReference[];
  calls: Array<{ receiver?: string; name: string; line: number }>;
}

function nodeName(node: ts.Node): string | undefined {
  if (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node) || ts.isMethodDeclaration(node))
    return node.name?.getText();
  if (
    ts.isVariableDeclaration(node) &&
    node.initializer &&
    (ts.isArrowFunction(node.initializer) || ts.isFunctionExpression(node.initializer))
  )
    return node.name.getText();
  return undefined;
}

function namedBindings(named: ts.NamedImportBindings | undefined): ImportReference['bindings'] {
  if (!named) return [];
  if (ts.isNamespaceImport(named)) return [{ local: named.name.text, imported: '*' }];
  return named.elements.map((item) => ({
    local: item.name.text,
    imported: item.propertyName?.text ?? item.name.text,
  }));
}

function importBindings(clause: ts.ImportClause | undefined): ImportReference['bindings'] {
  const defaultBinding = clause?.name ? [{ local: clause.name.text, imported: 'default' }] : [];
  return [...defaultBinding, ...namedBindings(clause?.namedBindings)];
}

function readImport(node: ts.Node): ImportReference | undefined {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    return { specifier: node.moduleSpecifier.text, bindings: importBindings(node.importClause) };
  }
  if (
    ts.isExportDeclaration(node) &&
    node.moduleSpecifier &&
    ts.isStringLiteral(node.moduleSpecifier)
  ) {
    return { specifier: node.moduleSpecifier.text, bindings: [] };
  }
  return undefined;
}

function readCall(node: ts.Node, file: ts.SourceFile): SourceAnalysis['calls'][number] | undefined {
  if (!ts.isCallExpression(node)) return undefined;
  const expression = node.expression;
  const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
  if (ts.isIdentifier(expression)) return { name: expression.text, line };
  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
    return { receiver: expression.expression.text, name: expression.name.text, line };
  }
  return undefined;
}

export function analyzeSource(path: string, content: string): SourceAnalysis {
  const result: SourceAnalysis = {
    supported: /\.[cm]?[jt]sx?$/.test(path),
    symbols: [],
    imports: [],
    calls: [],
  };
  if (!result.supported) return result;
  const file = ts.createSourceFile(path, content, ts.ScriptTarget.Latest, true);
  function visit(node: ts.Node): void {
    const name = nodeName(node);
    if (name)
      result.symbols.push({
        name,
        kind: ts.isClassDeclaration(node) ? 'class' : 'function',
        startLine: file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1,
        endLine: file.getLineAndCharacterOfPosition(node.getEnd()).line + 1,
      });
    const reference = readImport(node);
    if (reference) result.imports.push(reference);
    const call = readCall(node, file);
    if (call) result.calls.push(call);
    ts.forEachChild(node, visit);
  }
  visit(file);
  return result;
}

/** Prefer the innermost declaration, avoiding duplicated class/function bodies. */
export function enclosingSymbols(analysis: SourceAnalysis, lines: number[]): SymbolRange[] {
  const selected = new Map<string, SymbolRange>();
  for (const line of lines) {
    const symbol = analysis.symbols
      .filter((item) => item.startLine <= line && line <= item.endLine)
      .sort((a, b) => a.endLine - a.startLine - (b.endLine - b.startLine))[0];
    if (symbol) selected.set(`${symbol.startLine}:${symbol.endLine}`, symbol);
  }
  return [...selected.values()].sort((a, b) => a.startLine - b.startLine);
}
