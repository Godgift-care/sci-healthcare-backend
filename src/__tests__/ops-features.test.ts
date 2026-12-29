import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import pino from 'pino';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import {
  isWithinMaintenanceWindow,
  maintenanceStatements,
  parseMaintenanceTables,
  parseMaintenanceWindows,
  runMaintenanceJob,
  runScheduledMaintenanceJob,
  startDatabaseMaintenanceScheduler,
} from '../lib/db-maintenance.js';
import { beginDraining, isDraining, resetDraining, waitForDrain } from '../lib/draining.js';
import {
  DEFAULT_REDACT_FIELDS,
  logRedactionOptions,
  parseRedactFields,
  redactBeneficiaryRef,
  redactionPaths,
  redactLogObject,
  redactUrl,
} from '../lib/log-redaction.js';
import {
  dryRunMigrations,
  listMigrationDirs,
  parseMigrateArgs,
  pendingMigrations,
} from '../scripts/migrate.js';

describe('configurable log redaction (#448)', () => {
  it('parses a field list, dropping blanks and duplicates', () => {
    expect(parseRedactFields(' beneficiaryRef, patientName ,,beneficiaryRef ')).toEqual([
      'beneficiaryRef',
      'patientName',
    ]);
    expect(parseRedactFields('')).toEqual([]);
    expect(parseRedactFields(undefined)).toEqual([]);
    expect(DEFAULT_REDACT_FIELDS).toContain('beneficiaryRef');
    expect(DEFAULT_REDACT_FIELDS).toContain('beneficiaryAddress');
  });

  it('returns URLs and objects unchanged when no fields are configured', () => {
    expect(redactUrl('/v?beneficiaryRef=secret', [])).toBe('/v?beneficiaryRef=secret');
    // A dotted field cannot match a query parameter; skip it cleanly.
    expect(redactUrl('/v?beneficiaryRef=secret', ['nested.ref'])).toBe('/v?beneficiaryRef=secret');
    const input = { beneficiaryRef: 'secret' };
    expect(redactLogObject(input, [])).toBe(input);
    expect(redactionPaths(['bad-field'])).toEqual([]);
  });

  it('masks configured fields in URLs and leaves other parameters alone', () => {
    const fields = ['beneficiaryRef', 'patientEmail'];
    expect(redactUrl('/v?beneficiaryRef=abc&limit=10&patientEmail=a@b.c', fields)).toBe(
      '/v?beneficiaryRef=%5Bredacted%5D&limit=10&patientEmail=%5Bredacted%5D',
    );
    expect(redactUrl('/v?limit=10', fields)).toBe('/v?limit=10');
  });

  it('keeps the single-field helper compatible', () => {
    expect(redactBeneficiaryRef('/vouchers?beneficiaryRef=secret')).toBe(
      '/vouchers?beneficiaryRef=%5Bredacted%5D',
    );
  });

  it('deep-redacts structured objects, including nested and array values', () => {
    const input = {
      beneficiaryAddress: 'GABC',
      nested: { patientName: 'Ada', ok: true },
      list: [{ patientEmail: 'a@b.c' }],
      url: '/v?beneficiaryRef=secret',
    };
    expect(redactLogObject(input, DEFAULT_REDACT_FIELDS)).toEqual({
      beneficiaryAddress: '[redacted]',
      nested: { patientName: '[redacted]', ok: true },
      list: [{ patientEmail: '[redacted]' }],
      url: '/v?beneficiaryRef=%5Bredacted%5D',
    });
  });

  it('honours a custom field list through pino', () => {
    const lines: string[] = [];
    const log = pino(
      {
        ...logRedactionOptions(['customSecret']),
        level: 'info',
      },
      {
        write(chunk: string) {
          lines.push(chunk);
        },
      } as never,
    );
    log.info(
      { customSecret: 'top-secret', nested: { customSecret: 'inner-secret' }, safe: 'ok' },
      'hello',
    );
    const all = lines.join('');
    expect(all).not.toContain('top-secret');
    expect(all).not.toContain('inner-secret');
    expect(all).toContain('safe');
  });
});

describe('rolling-restart draining (#449)', () => {
  let app: Awaited<ReturnType<typeof buildApp>>;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
  });

  afterAll(async () => {
    resetDraining();
    await app.close();
  });

  it('reports /ready as draining with 503 once shutdown starts', async () => {
    resetDraining();
    expect(isDraining()).toBe(false);
    beginDraining();
    expect(isDraining()).toBe(true);

    const res = await app.inject({ method: 'GET', url: '/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'draining', checks: { draining: true } });

    resetDraining();
  });

  it('waits for the configured drain window', async () => {
    await expect(waitForDrain(0)).resolves.toBeUndefined();
    const started = Date.now();
    await waitForDrain(10);
    expect(Date.now() - started).toBeGreaterThanOrEqual(5);
  });
});

describe('database maintenance (#450)', () => {
  it('parses windows and handles overnight ranges', () => {
    const windows = parseMaintenanceWindows('02:00-04:00,23:00-01:00');
    expect(windows).toEqual([
      { start: 120, end: 240 },
      { start: 1380, end: 60 },
    ]);
    expect(isWithinMaintenanceWindow(new Date('2026-01-01T03:00:00Z'), windows)).toBe(true);
    expect(isWithinMaintenanceWindow(new Date('2026-01-01T05:00:00Z'), windows)).toBe(false);
    expect(isWithinMaintenanceWindow(new Date('2026-01-01T23:30:00Z'), windows)).toBe(true);
    expect(isWithinMaintenanceWindow(new Date('2026-01-01T00:30:00Z'), windows)).toBe(true);
    expect(isWithinMaintenanceWindow(new Date('2026-01-01T01:30:00Z'), windows)).toBe(false);
  });

  it('rejects malformed windows and unsafe table names', () => {
    expect(() => parseMaintenanceWindows('2:00-4:00')).toThrow(/Invalid DB_MAINTENANCE_WINDOWS/);
    expect(() => parseMaintenanceWindows('02:00')).toThrow(/Invalid DB_MAINTENANCE_WINDOWS/);
    expect(() => parseMaintenanceWindows('02:00-04:00-05:00')).toThrow(
      /Invalid DB_MAINTENANCE_WINDOWS/,
    );
    expect(() => parseMaintenanceTables('Voucher; DROP TABLE x')).toThrow(
      /Invalid DB_MAINTENANCE_REINDEX_TABLES/,
    );
    expect(parseMaintenanceWindows(' , 02:00-04:00')).toEqual([{ start: 120, end: 240 }]);
    expect(parseMaintenanceTables(' , Voucher, ')).toEqual(['Voucher']);
    expect(isWithinMaintenanceWindow(new Date('2026-01-01T00:00:00Z'), [])).toBe(true);
  });

  it('builds the expected statements', () => {
    expect(parseMaintenanceTables('Voucher, Receipt, Voucher')).toEqual(['Voucher', 'Receipt']);
    expect(maintenanceStatements('vacuum')).toEqual(['VACUUM (ANALYZE)']);
    expect(maintenanceStatements('reindex', ['Voucher'])).toEqual(['REINDEX TABLE "Voucher"']);
    expect(maintenanceStatements('reindex')).toEqual(['REINDEX SCHEMA public']);
    // Validated where the SQL is built, not only when parsed from the env.
    expect(() => maintenanceStatements('reindex', ['Voucher"; DROP TABLE "Receipt'])).toThrow(
      /Invalid maintenance table name/,
    );
  });

  it('runs a job directly with dry-run and non-Postgres skip paths', async () => {
    const executed: string[] = [];
    const client = {
      $executeRawUnsafe: async (sql: string) => {
        executed.push(sql);
        return 1;
      },
    } as never;

    await expect(runMaintenanceJob(client, 'vacuum', { dryRun: true })).resolves.toEqual({
      job: 'vacuum',
      statements: ['VACUUM (ANALYZE)'],
      executed: false,
    });
    // A non-Postgres engine skips the job. Explicit, so the test means the
    // same thing on the SQLite and Postgres CI legs.
    await expect(runMaintenanceJob(client, 'vacuum', { postgres: false })).resolves.toMatchObject({
      executed: false,
      skipped: 'maintenance jobs require Postgres',
    });
    await expect(runMaintenanceJob(client, 'vacuum', { postgres: true })).resolves.toMatchObject({
      executed: true,
    });
    await runMaintenanceJob(client, 'reindex', {
      tables: ['Voucher', 'Receipt'],
      postgres: true,
    });
    expect(executed).toEqual([
      'VACUUM (ANALYZE)',
      'REINDEX TABLE "Voucher"',
      'REINDEX TABLE "Receipt"',
    ]);
  });

  it('uses the advisory lock and skips when another instance holds it', async () => {
    const executed: string[] = [];
    const lockRows: Array<Array<{ locked: boolean }>> = [
      [{ locked: false }],
      [],
      [{ locked: true }],
    ];
    const client = {
      $executeRawUnsafe: async (sql: string) => {
        executed.push(sql);
        return 1;
      },
      // Tagged-template calls: record the SQL text and the bound lock key.
      $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
        const sql = strings.join('?');
        if (sql.includes('pg_advisory_unlock')) {
          executed.push(sql);
          expect(values).toEqual(['sci-healthcare:db-maintenance']);
          return [];
        }
        expect(values).toEqual(['sci-healthcare:db-maintenance']);
        return lockRows.shift() ?? [];
      },
    } as never;

    await expect(
      runScheduledMaintenanceJob(client, 'vacuum', { postgres: false }),
    ).resolves.toMatchObject({
      executed: false,
      skipped: 'maintenance jobs require Postgres',
    });
    await expect(
      runScheduledMaintenanceJob(client, 'reindex', { postgres: true }),
    ).resolves.toMatchObject({
      executed: false,
      skipped: 'another instance holds the maintenance lock',
    });
    await expect(
      runScheduledMaintenanceJob(client, 'reindex', { tables: ['Voucher'], postgres: true }),
    ).resolves.toMatchObject({
      executed: false,
      skipped: 'another instance holds the maintenance lock',
    });
    const ran = await runScheduledMaintenanceJob(client, 'reindex', {
      tables: ['Voucher'],
      postgres: true,
    });
    expect(ran.executed).toBe(true);
    expect(executed[0]).toBe('REINDEX TABLE "Voucher"');
    expect(executed[1]).toContain('pg_advisory_unlock');
  });

  it('does nothing when disabled or after stop', async () => {
    const logs: unknown[][] = [];
    const log = {
      info: (...args: unknown[]) => logs.push(args),
      warn: () => {},
      error: (...args: unknown[]) => logs.push(args),
    };
    const scheduler = startDatabaseMaintenanceScheduler({
      log: log as never,
      enabled: false,
      windows: '',
      tables: '',
      now: () => new Date('2026-01-01T02:00:00Z'),
    });
    await scheduler.tick(new Date('2026-01-01T02:05:00Z'));
    scheduler.stop();
    await scheduler.tick(new Date('2026-01-01T02:06:00Z'));
    expect(logs).toEqual([]);
  });

  it('logs skipped jobs when the engine is not Postgres, then stops', async () => {
    const logs: unknown[][] = [];
    const log = {
      info: (...args: unknown[]) => logs.push(args),
      warn: () => {},
      error: (...args: unknown[]) => logs.push(args),
    };
    const scheduler = startDatabaseMaintenanceScheduler({
      log: log as never,
      enabled: true,
      windows: '',
      tables: '',
      vacuumIntervalMs: 1,
      reindexIntervalMs: 1,
      postgres: false,
      now: () => new Date('2026-01-01T00:00:00Z'),
    });
    try {
      await scheduler.tick(new Date('2026-01-01T00:00:01Z'));
    } finally {
      scheduler.stop();
    }
    expect(logs.some((args) => JSON.stringify(args).includes('database maintenance skipped'))).toBe(
      true,
    );
  });

  it('logs failures and ignores a tick that overlaps a running one', async () => {
    const logs: unknown[][] = [];
    const log = {
      info: (...args: unknown[]) => logs.push(args),
      warn: () => {},
      error: (...args: unknown[]) => logs.push(args),
    };
    let release = (): void => {};
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let attempts = 0;
    const client = {
      $executeRawUnsafe: async (sql: string) => {
        if (sql.includes('pg_advisory_unlock')) return 1;
        attempts += 1;
        await gate;
        throw new Error('boom');
      },
      $queryRaw: async () => [{ locked: true }],
    } as never;
    const scheduler = startDatabaseMaintenanceScheduler({
      log: log as never,
      enabled: true,
      windows: '',
      tables: '',
      vacuumIntervalMs: 1,
      reindexIntervalMs: 999_999,
      tickMs: 999_999,
      now: () => new Date('2026-01-01T00:00:00Z'),
      postgres: true,
      client,
    });
    try {
      const first = scheduler.tick(new Date('2026-01-01T00:00:01Z'));
      await scheduler.tick(new Date('2026-01-01T00:00:02Z'));
      release();
      await first;
    } finally {
      scheduler.stop();
    }
    expect(attempts).toBe(1);
    expect(logs.some((args) => JSON.stringify(args).includes('database maintenance failed'))).toBe(
      true,
    );
  });

  it('runs due jobs only inside a window and respects the interval', async () => {
    const executed: string[] = [];
    const logs: string[] = [];
    const log = {
      info: (...args: unknown[]) => logs.push(JSON.stringify(args)),
      warn: () => {},
      error: (...args: unknown[]) => logs.push(JSON.stringify(args)),
    };
    let now = new Date('2026-01-01T02:00:00Z');
    const scheduler = startDatabaseMaintenanceScheduler({
      log: log as never,
      enabled: true,
      windows: '02:00-04:00',
      vacuumIntervalMs: 60_000,
      reindexIntervalMs: 60_000,
      tables: '',
      tickMs: 999_999,
      now: () => now,
      postgres: true,
      client: {
        $executeRawUnsafe: async (sql: string) => {
          executed.push(sql);
          return 1;
        },
        $queryRaw: async () => [{ locked: true }],
      } as never,
    });
    try {
      // The scheduler starts with last-run = now, so nothing is due yet.
      await scheduler.tick(now);
      expect(executed).toEqual([]);

      now = new Date('2026-01-01T02:02:00Z');
      await scheduler.tick(now);
      expect(executed).toContain('VACUUM (ANALYZE)');
      expect(executed).toContain('REINDEX SCHEMA public');

      executed.length = 0;
      await scheduler.tick(new Date('2026-01-01T05:00:00Z'));
      expect(executed).toEqual([]);
    } finally {
      scheduler.stop();
    }
    expect(logs.length).toBeGreaterThan(0);
  });
});

describe('migration runner dry-run (#447)', () => {
  it('parses --dry-run and rejects unknown flags', () => {
    expect(parseMigrateArgs([])).toEqual({ dryRun: false });
    expect(parseMigrateArgs(['--dry-run'])).toEqual({ dryRun: true });
    expect(() => parseMigrateArgs(['--nope'])).toThrow();
  });

  it('lists migrations in order and selects only pending ones', () => {
    const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
    try {
      for (const name of ['20260102000000_b', '20260101000000_a']) {
        mkdirSync(join(dir, name));
        writeFileSync(join(dir, name, 'migration.sql'), `SELECT '${name}';`);
      }
      mkdirSync(join(dir, '00000000000000_empty'));
      expect(listMigrationDirs(dir)).toEqual(['20260101000000_a', '20260102000000_b']);
      expect(pendingMigrations(listMigrationDirs(dir), new Set(['20260101000000_a']))).toEqual([
        '20260102000000_b',
      ]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('prints the pending SQL without applying it', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
    try {
      mkdirSync(join(dir, '20260101000000_init'));
      writeFileSync(
        join(dir, '20260101000000_init', 'migration.sql'),
        'CREATE TABLE t (id int);\n',
      );
      const lines: string[] = [];
      const pending = await dryRunMigrations(
        {
          $queryRaw: async () => {
            throw Object.assign(new Error('relation "_prisma_migrations" does not exist'), {
              code: 'P2021',
            });
          },
        } as never,
        dir,
        (line) => lines.push(line),
      );
      expect(pending).toEqual(['20260101000000_init']);
      const output = lines.join('\n');
      expect(output).toContain('-- Migration: 20260101000000_init');
      expect(output).toContain('CREATE TABLE t (id int);');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports no pending migrations when all are applied', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'migrations-'));
    try {
      mkdirSync(join(dir, '20260101000000_init'));
      writeFileSync(join(dir, '20260101000000_init', 'migration.sql'), 'SELECT 1;');
      const lines: string[] = [];
      await dryRunMigrations(
        {
          $queryRaw: async () => [
            {
              migration_name: '20260101000000_init',
              finished_at: '2026-01-01',
              rolled_back_at: null,
            },
          ],
        } as never,
        dir,
        (line) => lines.push(line),
      );
      expect(lines).toEqual(['No pending migrations.']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
