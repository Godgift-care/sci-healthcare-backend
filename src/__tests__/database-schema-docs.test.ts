import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

import {
  ER_BEGIN,
  ER_END,
  ER_GROUPS,
  LOGICAL_REFERENCES,
  parseModels,
  renderErDiagrams,
  spliceErDiagrams,
} from '../lib/er-diagram.js';

/**
 * `docs/database-schema.md` carries entity-relationship diagrams generated
 * from `prisma/schema.prisma` (#469). The test regenerates them and compares,
 * so a schema change that skips `npm run docs:er` fails here rather than
 * leaving a stale picture behind.
 */

const schema = readFileSync(new URL('../../prisma/schema.prisma', import.meta.url), 'utf8');
const doc = readFileSync(new URL('../../docs/database-schema.md', import.meta.url), 'utf8');

describe('docs/database-schema.md (#469)', () => {
  it('holds exactly the diagrams the current schema renders (run `npm run docs:er`)', () => {
    expect(spliceErDiagrams(doc, schema)).toBe(doc);
  });

  it('renders the same diagrams after scripts/use-postgres.sh rewrites the schema', () => {
    // The CI Postgres jobs switch the provider and land the `// pg:decimal`
    // columns as `Decimal`; the committed doc must still match there.
    const postgres = schema
      .replace('provider = "sqlite"', 'provider = "postgresql"')
      .replace(/^(.*)\bString(\??)(.*\/\/ pg:decimal)$/gm, '$1Decimal$2 @db.Decimal(39, 0)$3');
    expect(postgres).toContain('@db.Decimal(39, 0)');
    expect(renderErDiagrams(postgres)).toBe(renderErDiagrams(schema));
  });

  it('draws every model in the schema with its columns', () => {
    const models = parseModels(schema);
    expect(models.length).toBeGreaterThanOrEqual(15);
    const rendered = renderErDiagrams(schema);
    const names = new Set(models.map((m) => m.name));
    for (const model of models) {
      expect(rendered, model.name).toContain(`  ${model.name} {`);
      for (const field of model.fields) {
        if (names.has(field.type)) continue;
        expect(rendered, `${model.name}.${field.name}`).toMatch(
          new RegExp(`^ {4}${field.type} ${field.name}\\b`, 'm'),
        );
      }
    }
  });

  it('draws the enforced relations as solid lines and the logical ones dotted', () => {
    const rendered = renderErDiagrams(schema);
    expect(rendered).toContain('Provider ||--o{ Voucher : "providerAddress"');
    expect(rendered).toContain('Provider ||--o{ Service : "providerAddress"');
    expect(rendered).toContain('Deployment |o--o{ Voucher : "deploymentId"');
    expect(rendered).toContain('Voucher |o..o| Receipt : "voucherId (not enforced)"');
    expect(rendered).toContain('Attester |o..o{ Voucher : "attestedBy (not enforced)"');
  });

  it('marks keys: primary, foreign (enforced or not) and single-column unique', () => {
    const rendered = renderErDiagrams(schema);
    expect(rendered).toMatch(/^ {4}String id PK$/m);
    expect(rendered).toMatch(/^ {4}String providerAddress FK$/m);
    expect(rendered).toMatch(/^ {4}String contractId UK$/m);
    expect(rendered).toMatch(/^ {4}String voucherId PK, FK$/m);
    expect(rendered).toMatch(/^ {4}String attestedBy FK "nullable"$/m);
  });

  it('keeps the generated section between its markers', () => {
    expect(doc.indexOf(ER_BEGIN)).toBeGreaterThan(-1);
    expect(doc.indexOf(ER_END)).toBeGreaterThan(doc.indexOf(ER_BEGIN));
    expect(() => spliceErDiagrams('no markers here', schema)).toThrow(/markers/);
  });

  it('refuses to render when a model is in no diagram group', () => {
    const extra = `${schema}\nmodel Orphan {\n  id String @id\n}\n`;
    expect(() => renderErDiagrams(extra)).toThrow(/missing Orphan/);
  });

  it('refuses to render when a logical reference names a column that is gone', () => {
    const ref = LOGICAL_REFERENCES.find((r) => r.from === 'Voucher' && r.column === 'attestedBy')!;
    const without = schema.replace(/^ {2}attestedBy\s+String\?.*$/m, '');
    expect(without).not.toBe(schema);
    expect(() => renderErDiagrams(without)).toThrow(new RegExp(`${ref.from}\\.${ref.column}`));
  });

  it('groups every model at least once', () => {
    const grouped = new Set(ER_GROUPS.flatMap((g) => g.models));
    expect([...grouped].sort()).toEqual(
      parseModels(schema)
        .map((m) => m.name)
        .sort(),
    );
  });
});
