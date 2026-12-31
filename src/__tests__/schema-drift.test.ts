import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * Issue #466: CI must compare the schema the committed migrations produce
 * with the declared Prisma schema and fail when they diverge.
 *
 * The executable check is `scripts/check-schema-drift.sh`, run by the CI
 * migrations job against Postgres. This fast test runs on every `npm test`
 * and asserts the script and workflow still contain the steps that make the
 * check meaningful.
 */
const root = new URL('../../', import.meta.url);
const script = readFileSync(new URL('scripts/check-schema-drift.sh', root), 'utf8');
const ci = readFileSync(new URL('.github/workflows/ci.yml', root), 'utf8');
const schema = readFileSync(new URL('prisma/schema.prisma', root), 'utf8');

describe('database schema drift detection (#466)', () => {
  it('has a non-empty migration.sql in every committed migration', () => {
    const migrationsDir = new URL('prisma/migrations/', root);
    const dirs = readdirSync(migrationsDir)
      .filter((name) => statSync(new URL(name, migrationsDir)).isDirectory())
      .sort();
    expect(dirs.length).toBeGreaterThan(0);
    for (const name of dirs) {
      const file = new URL(`${name}/migration.sql`, migrationsDir);
      expect(existsSync(file), `${name}/migration.sql`).toBe(true);
      expect(readFileSync(file, 'utf8').trim(), `${name}/migration.sql`).not.toBe('');
    }
  });

  it('applies every migration to a fresh database then diffs against schema.prisma', () => {
    expect(script).toContain('prisma migrate deploy');
    expect(script).toContain('prisma migrate diff');
    expect(script).toContain('--from-url');
    expect(script).toContain('--to-schema-datamodel');
    expect(script).toContain('--exit-code');
    expect(script).toContain('prisma/schema.prisma');
    expect(script).toContain('exit 1');
    expect(script).toMatch(/DROP DATABASE IF EXISTS/);
  });

  it('requires Postgres and a Postgres-targeted schema', () => {
    expect(script).toMatch(/provider = "postgresql"/);
    expect(script).toMatch(/postgres\(ql\)\?:\/\//);
  });

  it('runs from the CI migrations job', () => {
    const migrationsJob = ci.slice(ci.indexOf('  migrations:\n'), ci.indexOf('  audit:\n'));
    expect(migrationsJob).toContain('./scripts/use-postgres.sh');
    expect(migrationsJob).toContain('./scripts/check-schema-drift.sh');
  });

  it('keeps the committed development schema on SQLite', () => {
    // The workflow switches the provider for the job; the committed file must
    // stay SQLite so local development needs no database server.
    expect(schema).toContain('provider = "sqlite"');
  });
});
