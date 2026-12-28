import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

import { env } from '../env.js';

/** Rows smaller than this use the existing multi-row insert path. */
export const COPY_BATCH_THRESHOLD = 100;

export type BulkRow = Record<string, unknown>;

export type BulkLoadOptions<T extends BulkRow> = {
  /** Postgres table name, exactly as created by Prisma (quoted internally). */
  table: string;
  /** Columns to load, in the same order as the row values. */
  columns: readonly string[];
  rows: readonly T[];
  /** SQLite / small-batch path; must produce the same rows as COPY. */
  fallback: (rows: readonly T[]) => Promise<void>;
  /** Minimum row count for COPY; defaults to `COPY_BATCH_THRESHOLD`. */
  threshold?: number;
  /** Overrides `DATABASE_URL` (tests, scripts). */
  connectionString?: string;
  /** Ignore duplicate primary/unique keys (replay-safe backfills). */
  onConflictDoNothing?: boolean;
};

export type BulkLoadResult = { mode: 'copy' | 'insert'; count: number };

export function isPostgresConnectionString(url: string): boolean {
  return /^postgres(ql)?:\/\//i.test(url);
}

/** Quotes a Postgres identifier, escaping embedded double quotes. */
export function quoteIdentifier(name: string): string {
  return `"${name.replaceAll('"', '""')}"`;
}

/** Escapes one value for COPY text format. */
export function escapeCopyValue(value: unknown): string {
  if (value === null || value === undefined) return '\\N';
  if (value instanceof Date) {
    // Prisma stores DateTime as UTC; COPY text accepts ISO without the zone.
    return value.toISOString().replace('T', ' ').replace('Z', '');
  }
  if (typeof value === 'boolean') return value ? 't' : 'f';
  if (typeof value === 'bigint') return value.toString();
  if (typeof value === 'number') return Number.isFinite(value) ? String(value) : '\\N';
  if (typeof value === 'object') {
    if (Buffer.isBuffer(value)) return `\\\\x${value.toString('hex')}`;
    return escapeCopyString(JSON.stringify(value));
  }
  if (typeof value === 'string') return escapeCopyString(value);
  if (typeof value === 'symbol') return escapeCopyString(value.description ?? '');
  return escapeCopyString('');
}

function escapeCopyString(value: string): string {
  return value
    .replaceAll('\\', '\\\\')
    .replaceAll('\t', '\\t')
    .replaceAll('\n', '\\n')
    .replaceAll('\r', '\\r')
    .replaceAll('\b', '\\b')
    .replaceAll('\f', '\\f')
    .replaceAll('\v', '\\v');
}

/** Serialises rows as PostgreSQL COPY text format (tab-separated, newline rows). */
export function toCopyText(columns: readonly string[], rows: readonly BulkRow[]): string {
  let out = '';
  for (const row of rows) {
    out += columns.map((column) => escapeCopyValue(row[column])).join('\t') + '\n';
  }
  return out;
}

type PgModule = typeof import('pg');
type PgCopyModule = typeof import('pg-copy-streams');

async function loadPg(): Promise<{ pg: PgModule; copyFrom: PgCopyModule['from'] }> {
  const pg = (await import('pg')) as unknown as PgModule & { default?: PgModule };
  const actualPg = pg.default ?? pg;
  const copyModule = (await import('pg-copy-streams')) as unknown as PgCopyModule & {
    default?: PgCopyModule;
  };
  const copyFrom = copyModule.from ?? copyModule.default?.from;
  if (!copyFrom) throw new Error('pg-copy-streams did not export from()');
  return { pg: actualPg, copyFrom };
}

/**
 * Loads rows with PostgreSQL `COPY ... FROM STDIN` in one transaction.
 *
 * When `onConflictDoNothing` is set the rows go through a temporary staging
 * table, then `INSERT ... SELECT ... ON CONFLICT DO NOTHING`, so an idempotent
 * replay or backfill can use COPY without failing on an existing key.
 */
export async function copyRowsWithPg(
  table: string,
  columns: readonly string[],
  rows: readonly BulkRow[],
  options: { connectionString?: string; onConflictDoNothing?: boolean } = {},
): Promise<void> {
  if (rows.length === 0) return;
  const connectionString = options.connectionString ?? env.DATABASE_URL;
  const { pg, copyFrom } = await loadPg();
  const client = new pg.Client({ connectionString });
  await client.connect();
  const quotedTable = quoteIdentifier(table);
  const quotedColumns = columns.map(quoteIdentifier).join(', ');
  try {
    await client.query('BEGIN');
    let copyTarget = quotedTable;
    if (options.onConflictDoNothing) {
      const temp = `"_bulk_copy_${Math.random().toString(36).slice(2, 10)}"`;
      // sql-parameterisation-allow: identifiers only (random temp name + quoteIdentifier); DDL cannot bind them
      await client.query(`CREATE TEMP TABLE ${temp} (LIKE ${quotedTable}) ON COMMIT DROP`);
      copyTarget = temp;
    }
    const copyStream = (client.query as unknown as (query: unknown) => NodeJS.WritableStream)(
      copyFrom(`COPY ${copyTarget} (${quotedColumns}) FROM STDIN`),
    );
    await pipeline(Readable.from([toCopyText(columns, rows)]), copyStream);
    if (options.onConflictDoNothing) {
      await client.query(
        // sql-parameterisation-allow: identifiers only, all passed through quoteIdentifier; values arrive via COPY
        `INSERT INTO ${quotedTable} (${quotedColumns}) SELECT ${quotedColumns} FROM ${copyTarget} ON CONFLICT DO NOTHING`,
      );
    }
    await client.query('COMMIT');
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch {
      // The original failure is the one worth reporting.
    }
    throw err;
  } finally {
    await client.end().catch(() => {});
  }
}

/**
 * Bulk-loads rows (#412): PostgreSQL COPY for large batches, the caller's
 * multi-row insert/upsert path on SQLite or for small batches.
 *
 * A COPY failure is rolled back before falling back to inserts, so a failed
 * attempt never leaves a partial batch behind.
 */
export async function bulkLoadRows<T extends BulkRow>(
  options: BulkLoadOptions<T>,
): Promise<BulkLoadResult> {
  const rows = options.rows;
  if (rows.length === 0) return { mode: 'insert', count: 0 };

  const connectionString = options.connectionString ?? env.DATABASE_URL;
  const threshold = options.threshold ?? COPY_BATCH_THRESHOLD;
  const useCopy = isPostgresConnectionString(connectionString) && rows.length >= threshold;

  if (useCopy) {
    try {
      await copyRowsWithPg(options.table, options.columns, rows, {
        connectionString,
        ...(options.onConflictDoNothing ? { onConflictDoNothing: true } : {}),
      });
      return { mode: 'copy', count: rows.length };
    } catch {
      // Fall through to the insert path. The COPY transaction rolled back.
    }
  }

  await options.fallback(rows);
  return { mode: 'insert', count: rows.length };
}
