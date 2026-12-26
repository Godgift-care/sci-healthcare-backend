import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

/**
 * Issue #461: every migration must have a tested rollback.
 *
 * The executable Postgres rollback test is
 * `scripts/check-migration-rollbacks.sh`, run by the CI migrations job. This
 * test is the fast guard that runs on every `npm test`: a migration cannot be
 * added without a non-empty `down.sql` beside its `migration.sql`, and the
 * rollback files must not contain the common destructive mistakes.
 */
const migrationsDir = new URL('../../prisma/migrations/', import.meta.url);

const migrationNames = readdirSync(migrationsDir)
  .filter((name) => {
    const path = new URL(`${name}/migration.sql`, migrationsDir);
    return existsSync(path) && statSync(path).isFile();
  })
  .sort();

describe('database migration rollbacks (#461)', () => {
  it('finds the committed migrations', () => {
    expect(migrationNames.length).toBeGreaterThan(0);
  });

  it('has a non-empty down.sql for every migration', () => {
    const missing = migrationNames.filter((name) => {
      const down = new URL(`${name}/down.sql`, migrationsDir);
      return !existsSync(down) || readFileSync(down, 'utf8').trim() === '';
    });
    expect(missing).toEqual([]);
  });

  it('does not drop the public schema or database in a rollback', () => {
    const dangerous = migrationNames.filter((name) => {
      const down = readFileSync(new URL(`${name}/down.sql`, migrationsDir), 'utf8');
      return /\bDROP\s+(SCHEMA|DATABASE)\b/i.test(down);
    });
    expect(dangerous).toEqual([]);
  });

  it('keeps every rollback statement idempotent where it drops objects', () => {
    const nonIdempotent: string[] = [];
    for (const name of migrationNames) {
      const down = readFileSync(new URL(`${name}/down.sql`, migrationsDir), 'utf8');
      for (const line of down.split('\n')) {
        if (/^\s*(DROP\s+TABLE|DROP\s+INDEX)\b/i.test(line) && !/IF\s+EXISTS/i.test(line)) {
          nonIdempotent.push(`${name}: ${line.trim()}`);
        }
        if (
          /^\s*ALTER\s+TABLE\b/i.test(line) &&
          /DROP\s+COLUMN\b/i.test(line) &&
          !/IF\s+EXISTS/i.test(line)
        ) {
          nonIdempotent.push(`${name}: ${line.trim()}`);
        }
      }
    }
    expect(nonIdempotent).toEqual([]);
  });
});
