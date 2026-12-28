import { readdirSync, readFileSync, statSync } from 'node:fs';
import { extname, join, relative, resolve, sep } from 'node:path';
import ts from 'typescript';

/**
 * Static audit for SQL query construction.
 *
 * The application talks to the database through Prisma's tagged-template APIs
 * (`$queryRaw`, `$executeRaw`, `Prisma.sql`), which send every interpolated
 * value as a bound parameter. The escape hatches (`$queryRawUnsafe`,
 * `$executeRawUnsafe`, `Prisma.raw`) and string-concatenated SQL bypass that
 * protection, so this check fails CI when it finds either.
 */

export type SqlLintRule = 'unsafe-raw' | 'prisma-raw' | 'sql-concatenation';

export type SqlViolation = {
  file: string;
  line: number;
  column: number;
  rule: SqlLintRule;
  message: string;
};

const SOURCE_EXTENSIONS = new Set(['.ts', '.mts', '.cts', '.js', '.mjs', '.cjs']);
const IGNORED_DIRECTORIES = new Set(['node_modules', 'dist', 'coverage', '.git', '.freebuff']);

const UNSAFE_RAW_METHODS = new Set(['$queryRawUnsafe', '$executeRawUnsafe']);

/**
 * Matches SQL that is recognisable as a query or clause. It sees SQL fragments
 * built from static text; dynamic parts are simply absent from the text.
 */
const SQL_PATTERN = new RegExp(
  [
    String.raw`\bSELECT\b[\s\S]*\bFROM\b`,
    String.raw`\bINSERT\s+INTO\b`,
    String.raw`\bREPLACE\s+INTO\b`,
    String.raw`\bUPDATE\s+[\w."\x60\[\]-]+\s+SET\b`,
    String.raw`\bDELETE\s+FROM\b`,
    String.raw`\bALTER\s+TABLE\b`,
    String.raw`\bDROP\s+(?:TABLE|INDEX|VIEW|SCHEMA|CONSTRAINT|TRIGGER)\b`,
    String.raw`\bCREATE\s+(?:TABLE|INDEX|UNIQUE\s+INDEX|VIEW|SCHEMA|TRIGGER|TEMP(?:ORARY)?\s+TABLE)\b`,
    String.raw`\bTRUNCATE\s+TABLE\b`,
    String.raw`\bPRAGMA\s+\w+`,
    String.raw`\bSAVEPOINT\s+\w+`,
    String.raw`\bRELEASE\s+SAVEPOINT\b`,
    String.raw`\bROLLBACK\s+TO\s+SAVEPOINT\b`,
    String.raw`\bWHERE\s+[\w."\x60\[\]-]+\s*(?:=|<>|!=|<=|>=|<|>|LIKE\b|IN\b|IS\b|BETWEEN\b)`,
  ].join('|'),
  'i',
);

/**
 * Uppercase-only clause fragments (`'ORDER BY ' + column`). Kept separate so
 * prose such as "order by code ascending" in a description is not mistaken
 * for SQL.
 */
const SQL_CLAUSE_PATTERN =
  /\b(?:ORDER\s+BY|GROUP\s+BY|INNER\s+JOIN|LEFT\s+(?:OUTER\s+)?JOIN|RIGHT\s+(?:OUTER\s+)?JOIN|FULL\s+(?:OUTER\s+)?JOIN|CROSS\s+JOIN)\b/;

function looksLikeSql(text: string): boolean {
  return SQL_PATTERN.test(text) || SQL_CLAUSE_PATTERN.test(text);
}

type DeclarationInfo = {
  pos: number;
  initializer: ts.Expression | undefined;
};

type DeclarationIndex = Map<string, DeclarationInfo[]>;

function calleeName(expression: ts.Expression): string | undefined {
  if (ts.isIdentifier(expression)) return expression.text;
  if (ts.isPropertyAccessExpression(expression)) return expression.name.text;
  return undefined;
}

function isPrismaRaw(expression: ts.Expression): boolean {
  return (
    ts.isPropertyAccessExpression(expression) &&
    expression.name.text === 'raw' &&
    ts.isIdentifier(expression.expression) &&
    expression.expression.text === 'Prisma'
  );
}

function isParameterisedSqlTag(tag: ts.LeftHandSideExpression): boolean {
  if (ts.isPropertyAccessExpression(tag)) {
    const method = tag.name.text;
    if (method === '$queryRaw' || method === '$executeRaw') return true;
    return method === 'sql' && ts.isIdentifier(tag.expression) && tag.expression.text === 'Prisma';
  }
  if (ts.isIdentifier(tag)) return tag.text === '$queryRaw' || tag.text === '$executeRaw';
  return false;
}

function collectDeclarations(sourceFile: ts.SourceFile): DeclarationIndex {
  const declarations: DeclarationIndex = new Map();
  const visit = (node: ts.Node): void => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      const list = declarations.get(node.name.text) ?? [];
      list.push({ pos: node.getStart(sourceFile), initializer: node.initializer });
      declarations.set(node.name.text, list);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return declarations;
}

function initializerFor(
  name: string,
  position: number,
  declarations: DeclarationIndex,
): ts.Expression | undefined {
  const candidates = declarations.get(name);
  if (!candidates) return undefined;
  let selected: DeclarationInfo | undefined;
  for (const candidate of candidates) {
    if (candidate.pos <= position) selected = candidate;
  }
  return selected?.initializer;
}

/**
 * Flattens the static parts of an expression so a query assembled from
 * literals, identifiers and template chunks can be recognised as SQL.
 */
function staticText(
  node: ts.Node | undefined,
  sourceFile: ts.SourceFile,
  declarations: DeclarationIndex,
  seen: Set<ts.Node>,
): string {
  if (!node || seen.has(node)) return '';
  seen.add(node);

  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) return node.text;

  if (ts.isTemplateExpression(node)) {
    let text = node.head.text;
    for (const span of node.templateSpans) {
      text += staticText(span.expression, sourceFile, declarations, seen);
      text += span.literal.text;
    }
    return text;
  }

  if (ts.isBinaryExpression(node)) {
    if (
      node.operatorToken.kind === ts.SyntaxKind.PlusToken ||
      node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken
    ) {
      return (
        staticText(node.left, sourceFile, declarations, seen) +
        staticText(node.right, sourceFile, declarations, seen)
      );
    }
    return '';
  }

  if (
    ts.isParenthesizedExpression(node) ||
    ts.isAsExpression(node) ||
    ts.isTypeAssertionExpression(node) ||
    ts.isNonNullExpression(node) ||
    ts.isSatisfiesExpression(node)
  ) {
    return staticText(node.expression, sourceFile, declarations, seen);
  }

  if (ts.isIdentifier(node)) {
    const initializer = initializerFor(node.text, node.getStart(sourceFile), declarations);
    return staticText(initializer, sourceFile, declarations, seen);
  }

  if (ts.isConditionalExpression(node)) {
    return `${staticText(node.whenTrue, sourceFile, declarations, seen)} ${staticText(
      node.whenFalse,
      sourceFile,
      declarations,
      seen,
    )}`;
  }

  return '';
}

function isPlusBinary(node: ts.Node): node is ts.BinaryExpression {
  return (
    ts.isBinaryExpression(node) &&
    (node.operatorToken.kind === ts.SyntaxKind.PlusToken ||
      node.operatorToken.kind === ts.SyntaxKind.PlusEqualsToken)
  );
}

/**
 * Some statements cannot take bind parameters at all: identifiers in DDL
 * (`REINDEX TABLE "x"`, `CREATE TEMP TABLE`), and Postgres `COPY`. Those may
 * be exempted one at a time with a line comment directly above (or at the end
 * of) the flagged line:
 *
 *   // sql-parameterisation-allow: table names come from a validated allow-list
 *
 * The reason is mandatory so every exemption is reviewable in the diff; an
 * annotation with a reason shorter than 10 characters does not count.
 */
const ALLOW_PATTERN = /\/\/\s*sql-parameterisation-allow:\s*(.+)$/;

function hasAllowAnnotation(text: string | undefined): boolean {
  const reason = text === undefined ? undefined : ALLOW_PATTERN.exec(text)?.[1]?.trim();
  return reason !== undefined && reason.length >= 10;
}

function isAllowed(lines: readonly string[], zeroBasedLine: number): boolean {
  return hasAllowAnnotation(lines[zeroBasedLine]) || hasAllowAnnotation(lines[zeroBasedLine - 1]);
}

/**
 * Returns every SQL parameterisation violation in one source file.
 */
export function findSqlViolations(file: string, source: string): SqlViolation[] {
  const scriptKind = /\.[cm]?js$/i.test(file) ? ts.ScriptKind.JS : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, scriptKind);
  const declarations = collectDeclarations(sourceFile);
  const violations: SqlViolation[] = [];

  const lines = source.split(/\r?\n/);
  const report = (node: ts.Node, rule: SqlLintRule, message: string): void => {
    const { line, character } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
    if (isAllowed(lines, line)) return;
    violations.push({ file, line: line + 1, column: character + 1, rule, message });
  };

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);
      if (name && UNSAFE_RAW_METHODS.has(name)) {
        report(
          node,
          'unsafe-raw',
          `${name} bypasses parameterisation; use the tagged-template $queryRaw/$executeRaw or Prisma.sql with placeholder values`,
        );
        return;
      }
      if (isPrismaRaw(node.expression)) {
        report(
          node,
          'prisma-raw',
          'Prisma.raw bypasses parameterisation; pass values through a tagged template or Prisma.sql',
        );
        return;
      }
    }

    if (ts.isTaggedTemplateExpression(node)) {
      const name = calleeName(node.tag);
      if (name && UNSAFE_RAW_METHODS.has(name)) {
        report(
          node,
          'unsafe-raw',
          `${name} bypasses parameterisation; use the tagged-template $queryRaw/$executeRaw or Prisma.sql with placeholder values`,
        );
        return;
      }
      if (isPrismaRaw(node.tag)) {
        report(
          node,
          'prisma-raw',
          'Prisma.raw bypasses parameterisation; pass values through a tagged template or Prisma.sql',
        );
        return;
      }
      if (isParameterisedSqlTag(node.tag)) {
        // The template itself is parameterised. Its interpolated expressions
        // can still contain unsafe code, so visit them but not the SQL text.
        if (ts.isTemplateExpression(node.template)) {
          for (const span of node.template.templateSpans) visit(span.expression);
        }
        return;
      }
    }

    if (ts.isTemplateExpression(node)) {
      const text = staticText(node, sourceFile, declarations, new Set());
      if (looksLikeSql(text)) {
        report(
          node,
          'sql-concatenation',
          'SQL query uses template interpolation; use a parameterised tagged template ($queryRaw/$executeRaw or Prisma.sql) instead',
        );
      }
    }

    if (isPlusBinary(node) && !isPlusBinary(node.parent)) {
      const text = staticText(node, sourceFile, declarations, new Set());
      if (looksLikeSql(text)) {
        report(
          node,
          'sql-concatenation',
          'SQL query is built with string concatenation; use a parameterised tagged template ($queryRaw/$executeRaw or Prisma.sql) instead',
        );
      }
    }

    ts.forEachChild(node, visit);
  };

  visit(sourceFile);
  return violations;
}

function isScannedFile(name: string): boolean {
  if (name.endsWith('.d.ts')) return false;
  return SOURCE_EXTENSIONS.has(extname(name).toLowerCase());
}

function collectFiles(target: string, files: string[]): void {
  const stats = statSync(target);
  if (stats.isDirectory()) {
    const entries = readdirSync(target, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    for (const entry of entries) {
      if (entry.isDirectory()) {
        if (IGNORED_DIRECTORIES.has(entry.name)) continue;
        collectFiles(join(target, entry.name), files);
      } else if (entry.isFile() && isScannedFile(entry.name)) {
        files.push(join(target, entry.name));
      }
    }
    return;
  }
  if (stats.isFile() && isScannedFile(target)) files.push(target);
}

export type SqlScanResult = {
  filesScanned: number;
  violations: SqlViolation[];
};

/**
 * Scans the given files or directories (default: the project root) for SQL
 * parameterisation violations.
 */
export function scanSqlParameterisation(
  targets: readonly string[] = ['.'],
  cwd: string = process.cwd(),
): SqlScanResult {
  const files: string[] = [];
  for (const target of targets) {
    collectFiles(resolve(cwd, target), files);
  }
  const uniqueFiles = [...new Set(files)].sort();
  const violations: SqlViolation[] = [];

  for (const absolute of uniqueFiles) {
    const file = relative(cwd, absolute).split(sep).join('/');
    const source = readFileSync(absolute, 'utf8');
    violations.push(...findSqlViolations(file, source));
  }

  violations.sort(
    (a, b) =>
      a.file.localeCompare(b.file) ||
      a.line - b.line ||
      a.column - b.column ||
      a.rule.localeCompare(b.rule),
  );

  return { filesScanned: uniqueFiles.length, violations };
}

export function formatSqlViolation(violation: SqlViolation): string {
  return `${violation.file}:${violation.line}:${violation.column} [${violation.rule}] ${violation.message}`;
}
