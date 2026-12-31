import type { PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

import { env } from '../env.js';
import { prisma } from '../db.js';
import { isPostgres } from './database.js';

/**
 * Periodic database maintenance (#450).
 *
 * VACUUM ANALYZE refreshes planner statistics and reclaims dead tuples;
 * REINDEX rebuilds bloat-prone indexes. Both are heavy and briefly lock
 * objects, so they only run inside configured low-traffic UTC windows. The
 * advisory lock keeps replicas from starting the same job at once.
 */

const MINUTES_PER_DAY = 24 * 60;

/** A UTC window `HH:MM-HH:MM`; `start > end` wraps past midnight. */
export type MaintenanceWindow = { start: number; end: number };

/** Parses `HH:MM` into minutes since midnight, or null when invalid. */
function parseClock(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value.trim());
  if (!match) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/**
 * Parses a comma-separated window list such as `02:00-04:00,14:00-15:00`.
 * Invalid entries fail loudly at boot instead of silently disabling the job.
 */
export function parseMaintenanceWindows(raw: string): MaintenanceWindow[] {
  const windows: MaintenanceWindow[] = [];
  for (const entry of raw.split(',')) {
    const trimmed = entry.trim();
    if (trimmed === '') continue;
    const [from, to, extra] = trimmed.split('-');
    const start = from === undefined ? null : parseClock(from);
    const end = to === undefined ? null : parseClock(to);
    if (start === null || end === null || extra !== undefined) {
      throw new Error('Invalid DB_MAINTENANCE_WINDOWS entry; expected HH:MM-HH:MM (UTC)');
    }
    windows.push({ start, end });
  }
  return windows;
}

/** True when the UTC time of `date` falls inside any configured window. */
export function isWithinMaintenanceWindow(
  date: Date,
  windows: readonly MaintenanceWindow[],
): boolean {
  if (windows.length === 0) return true;
  const minutes = date.getUTCHours() * 60 + date.getUTCMinutes();
  return windows.some(({ start, end }) =>
    start <= end ? minutes >= start && minutes < end : minutes >= start || minutes < end,
  );
}

/** A plain SQL identifier: the only shape a REINDEX target may take. */
const TABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;

/** Parses the optional comma-separated table allow-list for REINDEX. */
export function parseMaintenanceTables(raw: string): string[] {
  const tables: string[] = [];
  const seen = new Set<string>();
  for (const entry of raw.split(',')) {
    const table = entry.trim();
    if (table === '' || seen.has(table)) continue;
    if (!TABLE_NAME.test(table)) {
      throw new Error('Invalid DB_MAINTENANCE_REINDEX_TABLES entry');
    }
    seen.add(table);
    tables.push(table);
  }
  return tables;
}

export type MaintenanceJob = 'vacuum' | 'reindex';

/** The SQL statements each job runs, in order. */
export function maintenanceStatements(
  job: MaintenanceJob,
  tables: readonly string[] = [],
): string[] {
  if (job === 'vacuum') return ['VACUUM (ANALYZE)'];
  // Identifiers cannot be bound as parameters, so validate them here, where
  // the SQL is built, rather than trusting every caller to have parsed them.
  for (const table of tables) {
    if (!TABLE_NAME.test(table)) throw new Error(`Invalid maintenance table name: ${table}`);
  }
  return tables.length > 0
    ? tables.map((table) => `REINDEX TABLE "${table}"`)
    : ['REINDEX SCHEMA public'];
}

export type MaintenanceRunResult = {
  job: MaintenanceJob;
  statements: string[];
  executed: boolean;
  skipped?: string;
};

type SqlClient = Pick<PrismaClient, '$executeRawUnsafe'>;

/**
 * Runs one maintenance job, or only returns its SQL when `dryRun` is set.
 * Non-Postgres engines are skipped: the statements are Postgres-specific and
 * SQLite test databases do not need scheduled vacuuming.
 */
export async function runMaintenanceJob(
  client: SqlClient,
  job: MaintenanceJob,
  options: { tables?: readonly string[]; dryRun?: boolean; postgres?: boolean } = {},
): Promise<MaintenanceRunResult> {
  const statements = maintenanceStatements(job, options.tables ?? []);
  if (options.dryRun) return { job, statements, executed: false };
  if (!(options.postgres ?? isPostgres)) {
    return { job, statements, executed: false, skipped: 'maintenance jobs require Postgres' };
  }
  for (const statement of statements) {
    // sql-parameterisation-allow: VACUUM/REINDEX take identifiers, which cannot be bound; maintenanceStatements validates them
    await client.$executeRawUnsafe(statement);
  }
  return { job, statements, executed: true };
}

const ADVISORY_LOCK_KEY = 'sci-healthcare:db-maintenance';

type LockClient = Pick<PrismaClient, '$executeRawUnsafe' | '$queryRaw'>;

/**
 * Runs a job under a Postgres advisory lock, so two replicas waking at the
 * same window do not run REINDEX or VACUUM at the same time. The lock is
 * session-scoped and released in `finally`.
 */
export async function runScheduledMaintenanceJob(
  client: LockClient,
  job: MaintenanceJob,
  options: { tables?: readonly string[]; postgres?: boolean } = {},
): Promise<MaintenanceRunResult> {
  if (!(options.postgres ?? isPostgres)) {
    return {
      job,
      statements: maintenanceStatements(job, options.tables ?? []),
      executed: false,
      skipped: 'maintenance jobs require Postgres',
    };
  }

  const rows = await client.$queryRaw<
    { locked: boolean }[]
  >`SELECT pg_try_advisory_lock(hashtext(${ADVISORY_LOCK_KEY})) AS locked`;
  if (!rows[0]?.locked) {
    return {
      job,
      statements: maintenanceStatements(job, options.tables ?? []),
      executed: false,
      skipped: 'another instance holds the maintenance lock',
    };
  }

  try {
    return await runMaintenanceJob(client, job, { ...options, postgres: true });
  } finally {
    await client.$queryRaw`SELECT pg_advisory_unlock(hashtext(${ADVISORY_LOCK_KEY}))`;
  }
}

export type MaintenanceSchedulerOptions = {
  log: Pick<FastifyBaseLogger, 'info' | 'warn' | 'error'>;
  client?: LockClient;
  enabled?: boolean;
  windows?: string;
  vacuumIntervalMs?: number;
  reindexIntervalMs?: number;
  tables?: string;
  tickMs?: number;
  now?: () => Date;
  postgres?: boolean;
};

export type MaintenanceScheduler = {
  stop(): void;
  /** Exposed for tests: check the schedule once at `now`. */
  tick(now?: Date): Promise<void>;
};

const DEFAULT_TICK_MS = 60_000;

/**
 * Starts the background scheduler. A tick runs at most once a minute, checks
 * whether the UTC time is inside a configured window, and runs each job only
 * after its interval has elapsed since the previous run.
 */
export function startDatabaseMaintenanceScheduler(
  options: MaintenanceSchedulerOptions,
): MaintenanceScheduler {
  const config = env;
  const enabled = options.enabled ?? config.DB_MAINTENANCE_ENABLED === 'true';
  const windows = parseMaintenanceWindows(options.windows ?? config.DB_MAINTENANCE_WINDOWS);
  const vacuumIntervalMs = options.vacuumIntervalMs ?? config.DB_MAINTENANCE_VACUUM_INTERVAL_MS;
  const reindexIntervalMs = options.reindexIntervalMs ?? config.DB_MAINTENANCE_REINDEX_INTERVAL_MS;
  const tables = parseMaintenanceTables(options.tables ?? config.DB_MAINTENANCE_REINDEX_TABLES);
  const client = options.client ?? prisma;
  const now = options.now ?? (() => new Date());

  let lastVacuum = now().getTime();
  let lastReindex = now().getTime();
  let running = false;
  let stopped = false;

  const runJob = async (job: MaintenanceJob): Promise<void> => {
    try {
      const result = await runScheduledMaintenanceJob(client, job, {
        tables,
        ...(options.postgres === undefined ? {} : { postgres: options.postgres }),
      });
      if (result.executed) {
        options.log.info(
          { job: result.job, statements: result.statements },
          'database maintenance complete',
        );
      } else if (result.skipped) {
        options.log.info(
          { job: result.job, reason: result.skipped },
          'database maintenance skipped',
        );
      }
    } catch (err) {
      options.log.error({ err, job }, 'database maintenance failed');
    }
  };

  const tick = async (at: Date = now()): Promise<void> => {
    if (stopped || running || !enabled) return;
    if (!isWithinMaintenanceWindow(at, windows)) return;
    const timestamp = at.getTime();
    const due: MaintenanceJob[] = [];
    if (timestamp - lastVacuum >= vacuumIntervalMs) {
      lastVacuum = timestamp;
      due.push('vacuum');
    }
    if (timestamp - lastReindex >= reindexIntervalMs) {
      lastReindex = timestamp;
      due.push('reindex');
    }
    if (due.length === 0) return;
    running = true;
    try {
      for (const job of due) await runJob(job);
    } finally {
      running = false;
    }
  };

  const timer = enabled ? setInterval(() => void tick(), options.tickMs ?? DEFAULT_TICK_MS) : null;
  timer?.unref?.();

  if (enabled) {
    options.log.info('database maintenance scheduler started');
  }

  return {
    stop(): void {
      stopped = true;
      if (timer) clearInterval(timer);
    },
    tick,
  };
}

/** Exported for tests that assert the full-day edge. */
export const MINUTES_IN_DAY = MINUTES_PER_DAY;
