import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import type { PrismaClient } from '@prisma/client';

import { disconnect, prisma } from '../db.js';

/**
 * Migration runner (#447).
 *
 * Normal mode delegates to `prisma migrate deploy` so production keeps using
 * Prisma's own migration table and locking. `--dry-run` lists the migrations
 * that are not applied yet and prints their SQL without touching the schema.
 */

export type MigrateArgs = { dryRun: boolean };

export function parseMigrateArgs(argv: string[]): MigrateArgs {
  const { values } = parseArgs({
    args: argv,
    options: { 'dry-run': { type: 'boolean', default: false } },
    strict: true,
    allowPositionals: false,
  });
  return { dryRun: values['dry-run'] === true };
}

/** Migration directory names, oldest first. */
export function listMigrationDirs(migrationsDir: string): string[] {
  if (!existsSync(migrationsDir)) return [];
  return readdirSync(migrationsDir, { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .filter((name) => existsSync(join(migrationsDir, name, 'migration.sql')))
    .sort();
}

/** Reads one migration's SQL, exactly as committed. */
export function readMigrationSql(migrationsDir: string, name: string): string {
  return readFileSync(join(migrationsDir, name, 'migration.sql'), 'utf8');
}

/** Migration names already applied to this database, ignoring rolled-back rows. */
export async function readAppliedMigrations(
  client: Pick<PrismaClient, '$queryRawUnsafe'>,
): Promise<Set<string>> {
  try {
    const rows = await client.$queryRawUnsafe<
      Array<{ migration_name: string; finished_at: unknown; rolled_back_at: unknown }>
    >('SELECT migration_name, finished_at, rolled_back_at FROM "_prisma_migrations"');
    return new Set(
      rows
        .filter((row) => row.finished_at !== null && row.rolled_back_at === null)
        .map((row) => row.migration_name),
    );
  } catch (err) {
    const code = (err as { code?: string }).code;
    const message = err instanceof Error ? err.message : String(err);
    if (
      code === 'P2021' ||
      /no such table/i.test(message) ||
      /relation .*_prisma_migrations.* does not exist/i.test(message)
    ) {
      return new Set();
    }
    throw err;
  }
}

/** Pending migrations in execution order. */
export function pendingMigrations(all: readonly string[], applied: ReadonlySet<string>): string[] {
  return all.filter((name) => !applied.has(name));
}

/**
 * Prints the SQL for every pending migration. Returns the pending names so
 * callers and tests can assert what was shown without parsing stdout.
 */
export async function dryRunMigrations(
  client: Pick<PrismaClient, '$queryRawUnsafe'>,
  migrationsDir: string,
  write: (line: string) => void = (line) => console.log(line),
): Promise<string[]> {
  const all = listMigrationDirs(migrationsDir);
  const applied = await readAppliedMigrations(client);
  const pending = pendingMigrations(all, applied);

  if (pending.length === 0) {
    write('No pending migrations.');
    return pending;
  }

  for (const name of pending) {
    write(`-- Migration: ${name}`);
    write(readMigrationSql(migrationsDir, name).trimEnd());
    write('');
  }
  return pending;
}

function deploy(): number {
  const result = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
    stdio: 'inherit',
    env: process.env,
  });
  if (result.error) {
    console.error(result.error.message);
    return 1;
  }
  return result.status ?? 1;
}

async function main(argv: string[]): Promise<void> {
  const { dryRun } = parseMigrateArgs(argv);
  const migrationsDir = join(process.cwd(), 'prisma', 'migrations');

  if (dryRun) {
    await dryRunMigrations(prisma, migrationsDir);
    await disconnect();
    return;
  }

  process.exitCode = deploy();
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2)).catch(async (err: unknown) => {
    console.error(err);
    await disconnect().catch(() => {});
    process.exitCode = 1;
  });
}
