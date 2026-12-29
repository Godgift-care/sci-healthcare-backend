import { parseArgs } from 'node:util';
import { pathToFileURL } from 'node:url';
import pino from 'pino';
import type { FastifyBaseLogger } from 'fastify';
import type { Prisma } from '@prisma/client';

import { disconnect, prisma } from '../db.js';
import { env } from '../env.js';
import { reconcileRegistry } from '../stellar/reconcile-registry.js';
import {
  readVoucherFromChain,
  readVoucherOptionsFromChain,
  reconcile,
} from '../stellar/reconcile.js';

/**
 * Compares the stored vouchers with the contracts and reports the drift.
 *
 * Run it on a schedule. An indexer is a cache of the chain, and the poll
 * loop only ever moves forwards, so without a periodic comparison a missed
 * or mis-decoded event can sit unnoticed for weeks.
 *
 *   npm run indexer:reconcile                 # report only
 *   npm run indexer:reconcile -- --fix        # rewrite differing rows
 *   npm run indexer:reconcile -- --sample 100 # deeper spot-check of settled
 *
 * `--fix` only ever writes chain state into the database, never the other
 * way round: this service holds no keys and cannot change the chain.
 */
export type ReconcileCliArgs = {
  fix: boolean;
  sample: number;
  providers: boolean;
  vouchers: boolean;
};

export function parseReconcileArgs(argv: string[]): ReconcileCliArgs {
  const { values } = parseArgs({
    args: argv,
    options: {
      fix: { type: 'boolean', default: false },
      repair: { type: 'boolean', default: false },
      providers: { type: 'boolean', default: false },
      vouchers: { type: 'boolean', default: false },
      sample: { type: 'string' },
    },
    strict: true,
  });

  const sample = values.sample === undefined ? 25 : Number(values.sample);
  if (!Number.isInteger(sample) || sample < 0) {
    throw new Error('--sample <n> must be a non-negative integer');
  }

  const neitherTarget = !values.providers && !values.vouchers;
  return {
    fix: Boolean(values.fix || values.repair),
    sample,
    providers: Boolean(values.providers || neitherTarget),
    vouchers: Boolean(values.vouchers || neitherTarget),
  };
}

export type ReconcileDeps = {
  reconcile?: typeof reconcile;
  reconcileRegistry?: typeof reconcileRegistry;
  countMismatches?: (where: Prisma.ReconcileMismatchWhereInput) => Promise<number>;
  log?: FastifyBaseLogger;
};

export type ReconcileRunResult = {
  result: Record<string, unknown>;
  exitCode: number;
};

export async function runReconcile(
  args: ReconcileCliArgs,
  deps: ReconcileDeps = {},
): Promise<ReconcileRunResult> {
  const log: FastifyBaseLogger = deps.log ?? pino({ level: env.LOG_LEVEL });
  const reconcileFn = deps.reconcile ?? reconcile;
  const registryFn = deps.reconcileRegistry ?? reconcileRegistry;
  log.info({ ...args }, 'reconcile starting');

  const vouchers = args.vouchers
    ? await reconcileFn({
        read: readVoucherFromChain,
        readOptions: readVoucherOptionsFromChain,
        sample: args.sample,
        fix: args.fix,
        log,
      })
    : null;
  const providers = args.providers ? await registryFn({ fix: args.fix }) : null;

  const where: Prisma.ReconcileMismatchWhereInput = {
    OR: [
      ...(args.vouchers ? [{ kind: { in: ['field_mismatch', 'missing_on_chain'] } }] : []),
      ...(args.providers ? [{ kind: { in: ['provider', 'service'] } }] : []),
    ],
  };
  const openMismatches = await (deps.countMismatches
    ? deps.countMismatches(where)
    : prisma.reconcileMismatch.count({ where }));

  // Keep the original voucher counters at the top level for existing cron consumers.
  const result = { ...(vouchers ?? {}), ...(providers ? { providers } : {}), openMismatches };
  const exitCode = openMismatches > 0 || (providers?.errors ?? 0) > 0 ? 2 : 0;
  log.info(result, 'reconcile complete');
  return { result, exitCode };
}

export async function main(
  argv: string[] = process.argv.slice(2),
  deps: ReconcileDeps = {},
): Promise<number> {
  const args = parseReconcileArgs(argv);
  const { result, exitCode } = await runReconcile(args, deps);
  console.log(JSON.stringify(result));
  await disconnect();
  return exitCode;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  // Reject bad flags before any work starts, as the command always has.
  try {
    parseReconcileArgs(process.argv.slice(2));
  } catch (err) {
    // Only the fixed sample message is echoed; parseArgs errors quote user input.
    const sampleError = '--sample <n> must be a non-negative integer';
    console.error(
      err instanceof Error && err.message === sampleError
        ? sampleError
        : 'reconcile failed; verify CLI flags',
    );
    process.exit(1);
  }
  main()
    .then((code) => {
      process.exit(code);
    })
    .catch(() => {
      console.error('reconcile failed; verify CLI flags and database connectivity');
      process.exit(1);
    });
}
