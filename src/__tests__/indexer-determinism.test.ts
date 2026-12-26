/**
 * Indexing one recorded ledger range into two fresh databases has to produce
 * identical read models (#420).
 *
 * Each run is its own process with its own database: a SQLite file each, or a
 * Postgres schema each when the suite runs on Postgres.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it } from 'vitest';

import { isPostgresUrl, testDatabaseUrl } from '../../test/database-url.js';

const root = path.resolve(fileURLToPath(import.meta.url), '../../..');
const workDir = mkdtempSync(path.join(tmpdir(), 'determinism-'));

afterAll(() => rmSync(workDir, { recursive: true, force: true }));

function databaseUrl(name: string): string {
  const base = testDatabaseUrl();
  if (!isPostgresUrl(base)) return `file:${path.join(workDir, `${name}.db`)}`;
  const url = new URL(base);
  url.searchParams.set('schema', `determinism_${name}_${process.pid}`);
  return url.toString();
}

function run(name: string): { applied: number; dump: Record<string, string[]> } {
  const env = { ...process.env, DATABASE_URL: databaseUrl(name), LOG_LEVEL: 'fatal' };
  const options = { cwd: root, env, encoding: 'utf8' as const };
  execFileSync('npx', ['prisma', 'db', 'push', '--skip-generate'], options);
  const out = execFileSync('npx', ['tsx', 'src/__tests__/replay-dump.ts'], options);
  return JSON.parse(out) as ReturnType<typeof run>;
}

describe('indexer determinism (#420)', () => {
  it('builds identical read models from the same input', () => {
    const first = run('a');
    const second = run('b');

    expect(first.applied).toBeGreaterThan(0);
    expect(first.dump.Voucher).not.toHaveLength(0);
    expect(first.dump.FailedEvent).toHaveLength(0);
    expect(JSON.stringify(second.dump)).toBe(JSON.stringify(first.dump));
    expect(second.applied).toBe(first.applied);
  }, 180_000);
});
