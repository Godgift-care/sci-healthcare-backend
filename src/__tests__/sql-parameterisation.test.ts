import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { findSqlViolations, scanSqlParameterisation } from '../../scripts/sql-parameterisation.js';

function rules(source: string): string[] {
  return findSqlViolations('fixture.ts', source).map((violation) => violation.rule);
}

describe('SQL parameterisation lint', () => {
  it('rejects the unparameterised Prisma escape hatches', () => {
    const source = [
      'async function bad(prisma: PrismaClient, id: string, column: string) {',
      '  await prisma.$queryRawUnsafe("SELECT 1");',
      '  await prisma.$executeRawUnsafe(column);',
      '  await prisma.$queryRawUnsafe`SELECT * FROM "Voucher" WHERE id = ${id}`;',
      '  await prisma.$queryRaw(Prisma.raw(column));',
      '  return prisma.$queryRaw`SELECT ${Prisma.raw(id)}`;',
      '}',
    ].join('\n');

    expect(rules(source)).toEqual([
      'unsafe-raw',
      'unsafe-raw',
      'unsafe-raw',
      'prisma-raw',
      'prisma-raw',
    ]);
  });

  it('rejects SQL built by concatenation or template interpolation', () => {
    const source = [
      'async function bad(prisma: PrismaClient, id: string, table: string) {',
      '  const byPlus = "SELECT * FROM \\"Voucher\\" WHERE id = " + id;',
      '  const byTemplate = `DELETE FROM "Voucher" WHERE id = ${id}`;',
      '  const byTemplateSql = `SELECT * FROM ${table} WHERE "status" = ${id}`;',
      '  let byAppend = "SELECT * FROM \\"Voucher\\" ";',
      '  byAppend += id;',
      '  await prisma.$queryRawUnsafe(byPlus);',
      '  await prisma.$executeRawUnsafe(byTemplate);',
      '  return [byTemplateSql, byAppend];',
      '}',
    ].join('\n');

    expect(rules(source)).toEqual([
      'sql-concatenation',
      'sql-concatenation',
      'sql-concatenation',
      'sql-concatenation',
      'unsafe-raw',
      'unsafe-raw',
    ]);
  });

  it('accepts parameterised tagged templates and ordinary string concatenation', () => {
    const source = [
      'async function good(prisma: PrismaClient, id: string, label: string) {',
      '  const heading = "Voucher " + label;',
      '  const clauses = ["Ordered", "ascending"].join(" ");',
      '  const rows = await prisma.$queryRaw`SELECT * FROM "Voucher" WHERE id = ${id}`;',
      '  await prisma.$executeRaw`UPDATE "Voucher" SET id = ${id} WHERE id = ${id}`;',
      '  const sqlish = Prisma.sql`SELECT * FROM "Voucher" WHERE id = ${id}`;',
      '  return { heading, clauses, rows, sqlish };',
      '}',
    ].join('\n');

    expect(rules(source)).toEqual([]);
  });

  it('honours an allow annotation only when it gives a reason', () => {
    const source = [
      'async function ddl(prisma: PrismaClient, statement: string) {',
      '  // sql-parameterisation-allow: identifiers come from a validated allow-list',
      '  await prisma.$executeRawUnsafe(statement);',
      '  await prisma.$executeRawUnsafe(statement); // sql-parameterisation-allow: DDL identifier, quoted',
      '  // sql-parameterisation-allow: short',
      '  await prisma.$executeRawUnsafe(statement);',
      '  // sql-parameterisation-allow:',
      '  await prisma.$executeRawUnsafe(statement);',
      '  // sql-parameterisation-allow: applies to the next line only',
      '',
      '  await prisma.$executeRawUnsafe(statement);',
      '}',
    ].join('\n');

    expect(findSqlViolations('fixture.ts', source).map((v) => v.line)).toEqual([6, 8, 11]);
  });

  it('reports a violation at the line and column of the unsafe node', () => {
    const violations = findSqlViolations(
      'fixture.ts',
      ['const sql =', '  "SELECT * FROM users WHERE id = " + id;'].join('\n'),
    );

    expect(violations).toHaveLength(1);
    expect(violations[0]).toMatchObject({ file: 'fixture.ts', line: 2, column: 3 });
  });

  // Parses every source file, which under coverage takes about as long as the
  // default 5 s limit allows on a slow machine.
  it('passes on the repository source tree', { timeout: 30_000 }, () => {
    const root = fileURLToPath(new URL('../../', import.meta.url));
    const result = scanSqlParameterisation(
      ['src', 'scripts', 'packages', 'examples', 'test'],
      root,
    );

    expect(result.filesScanned).toBeGreaterThan(0);
    expect(result.violations).toEqual([]);
  });
});
