import ts from 'typescript';

const K = ts.SyntaxKind;
const binary = new Map<ts.SyntaxKind, (a: number, b: number) => number>([
  [K.PlusToken, (a, b) => a + b], [K.MinusToken, (a, b) => a - b],
  [K.AsteriskToken, (a, b) => a * b], [K.SlashToken, (a, b) => a / b],
  [K.PercentToken, (a, b) => a % b], [K.AmpersandToken, (a, b) => a & b],
  [K.BarToken, (a, b) => a | b], [K.CaretToken, (a, b) => a ^ b],
  [K.LessThanLessThanToken, (a, b) => a << b],
  [K.GreaterThanGreaterThanToken, (a, b) => a >> b],
  [K.GreaterThanGreaterThanGreaterThanToken, (a, b) => a >>> b],
]);

/**
 * Interpret one numeric function in a disposable worker. Only the parser and
 * operator table are reusable. Each vector gets fresh locals and no globals.
 * Keep JS number semantics, including explicit signed conversion with | 0.
 */
export function preview(language: 'js' | 'ts', source: string, inputs: number[]): number[] {
  if (language !== 'js' && language !== 'ts') throw Error('Choose JavaScript or TypeScript.');
  if (!inputs.length || inputs.length > 64 || inputs.some(x => (x | 0) !== x)) {
    throw Error('Supply 1–64 signed 32-bit integers.');
  }
  if (source.length > 16384 || new TextEncoder().encode(source).length > 16384) {
    throw Error('Line 1:1: Source exceeds 16 KiB.');
  }
  let file: ts.SourceFile;
  try {
    file = ts.createSourceFile('main.' + language, source, ts.ScriptTarget.ES2022, true,
      language === 'ts' ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  } catch {
    throw Error('Line 1:1: Cannot parse source. Check expression nesting.');
  }
  function diagnostic(position: number, message: string): never {
    const { line, character } = file.getLineAndCharacterOfPosition(position);
    throw Error(`Line ${line + 1}:${character + 1}: ${message}`);
  }
  // The pinned parser recovers malformed subtrees. Reject them before walking.
  const errors = (file as ts.SourceFile & { parseDiagnostics?: ts.Diagnostic[] }).parseDiagnostics;
  if (!errors) throw Error('Parser diagnostics unavailable.');
  const first = errors[0];
  if (first) diagnostic(first.start ?? 0, ts.flattenDiagnosticMessageText(first.messageText, ' '));

  function checkType(type?: ts.TypeNode) {
    if (type && (language !== 'ts' || type.kind !== K.NumberKeyword)) {
      diagnostic(type.getStart(), 'Only TypeScript number annotations are supported.');
    }
  }
  function checkName(identifier: ts.Identifier) {
    const name = identifier.text;
    const scanner = ts.createScanner(ts.ScriptTarget.ES2022, true, ts.LanguageVariant.Standard, name);
    if (scanner.scan() !== K.Identifier || name === 'eval' || name === 'arguments') {
      diagnostic(identifier.getStart(), 'Use a plain identifier for this binding.');
    }
  }
  const [fn, extra] = file.statements;
  if (extra) diagnostic(extra.getStart(), 'Keep only the transform function.');
  if (!fn || !ts.isFunctionDeclaration(fn) || fn.name?.text !== 'transform' ||
      (fn.modifiers && (fn.modifiers.length !== 1 || fn.modifiers[0]?.kind !== K.ExportKeyword)) || fn.asteriskToken || fn.typeParameters ||
      fn.parameters.length !== 1 || !fn.body) {
    return diagnostic(fn?.getStart() ?? 0, 'Define function transform(x) with a single numeric parameter.');
  }
  const param = fn.parameters[0]!;
  if (!ts.isIdentifier(param.name) || param.modifiers || param.dotDotDotToken || param.initializer || param.questionToken) {
    return diagnostic(param.getStart(), 'Use one required numeric parameter.');
  }
  checkName(param.name);
  checkType(param.type);
  checkType(fn.type);
  const statements = fn.body.statements;
  const last = statements.at(-1);
  if (!last || !ts.isReturnStatement(last) || !last.expression) {
    return diagnostic(last?.getStart() ?? fn.body.getStart(), 'End the function with return and a numeric expression.');
  }
  const result = last.expression;
  function evaluate(node: ts.Expression, locals: Map<string, number>, depth = 0): number {
    if (depth > 64) diagnostic(node.getStart(), 'Expression exceeds 64 levels.');
    const value = (child: ts.Expression) => evaluate(child, locals, depth + 1);
    if (ts.isParenthesizedExpression(node)) return value(node.expression);
    if (ts.isNumericLiteral(node) && /^(0|[1-9][0-9]*)$/.test(node.getText())) return Number(node.text);
    if (ts.isIdentifier(node) && locals.has(node.text)) return locals.get(node.text)!;
    if (ts.isPrefixUnaryExpression(node)) {
      if (node.operator === K.MinusToken) return -value(node.operand);
      if (node.operator === K.PlusToken) return value(node.operand);
      if (node.operator === K.TildeToken) return ~value(node.operand);
    }
    if (ts.isBinaryExpression(node)) {
      const op = binary.get(node.operatorToken.kind);
      if (op) return op(value(node.left), value(node.right));
    }
    return diagnostic(node.getStart(), 'Use decimal integers, local names, arithmetic or bitwise operators.');
  }
  const name = param.name.text;
  return inputs.map(input => {
    const locals = new Map([[name, input]]);
    for (const statement of statements.slice(0, -1)) {
      if (!ts.isVariableStatement(statement) || statement.modifiers ||
          (statement.declarationList.flags & ts.NodeFlags.BlockScoped) !== ts.NodeFlags.Const ||
          statement.declarationList.declarations.length !== 1) {
        return diagnostic(statement.getStart(), 'Use one local const per statement before return.');
      }
      const declaration = statement.declarationList.declarations[0]!;
      if (!ts.isIdentifier(declaration.name) || locals.has(declaration.name.text) ||
          !declaration.initializer || declaration.exclamationToken) {
        return diagnostic(declaration.getStart(), 'Give each const a new name and an initial value.');
      }
      checkName(declaration.name);
      checkType(declaration.type);
      locals.set(declaration.name.text, evaluate(declaration.initializer, locals));
    }
    const output = evaluate(result, locals);
    if ((output | 0) !== output) diagnostic(result.getStart(), `Input ${input} needs a signed 32-bit result.`);
    return output | 0;
  });
}
