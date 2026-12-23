import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import { disconnect, prisma } from '../db.js';
import { env } from '../env.js';
import {
  isWithinMaintenanceWindow,
  maintenanceStatements,
  parseMaintenanceTables,
  parseMaintenanceWindows,
  runScheduledMaintenanceJob,
  type MaintenanceJob,
} from '../lib/db-maintenance.js';
import { isPostgres } from '../lib/database.js';

/**
 * Manual database maintenance runner (#450).
 *
 * Runs VACUUM ANALYZE and/or REINDEX now, or prints the SQL with `--dry-run`.
 * Unless `--force` is given it refuses to run outside a configured UTC
 * low-traffic window, matching the background scheduler.
 */

export type DbMaintenanceArgs = {
  vacuum: boolean;
  reindex: boolean;
  dryRun: boolean;
  force: boolean;
  tables: string[] | null;
};

export function parseMaintenanceArgs(argv: string[]): DbMaintenanceArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      vacuum: { type: 'boolean', default: false },
      reindex: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      force: { type: 'boolean', default: false },
      tables: { type: 'string' },
    },
    strict: true,
    allowPositionals: false,
  });
  const explicit = values.vacuum === true || values.reindex === true;
  return {
    vacuum: explicit ? values.vacuum === true : true,
    reindex: explicit ? values.reindex === true : true,
    dryRun: values['dry-run'] === true,
    force: values.force === true,
    tables: values.tables === undefined ? null : parseMaintenanceTables(values.tables),
  };
}

async function main(argv: string[]): Promise<void> {
  const args = parseMaintenanceArgs(argv);
  const windows = parseMaintenanceWindows(env.DB_MAINTENANCE_WINDOWS);
  const tables = args.tables ?? parseMaintenanceTables(env.DB_MAINTENANCE_REINDEX_TABLES);
  const jobs: MaintenanceJob[] = [];
  if (args.vacuum) jobs.push('vacuum');
  if (args.reindex) jobs.push('reindex');

  if (args.dryRun) {
    for (const job of jobs) {
      for (const statement of maintenanceStatements(job, tables)) console.log(`${statement};`);
    }
    return;
  }

  if (!args.force && !isWithinMaintenanceWindow(new Date(), windows)) {
    console.log(
      `Outside DB_MAINTENANCE_WINDOWS (${env.DB_MAINTENANCE_WINDOWS} UTC); use --force to run anyway.`,
    );
    return;
  }

  if (!isPostgres) {
    console.log('Database maintenance requires Postgres; skipped on this database.');
    return;
  }

  for (const job of jobs) {
    const result = await runScheduledMaintenanceJob(prisma, job, { tables, postgres: true });
    if (result.executed) {
      console.log(`Ran ${job}: ${result.statements.join('; ')}`);
    } else if (result.skipped) {
      console.log(`Skipped ${job}: ${result.skipped}`);
    }
  }
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main(process.argv.slice(2))
    .catch((err: unknown) => {
      console.error(err);
      process.exitCode = 1;
    })
    .finally(() => disconnect());
}
