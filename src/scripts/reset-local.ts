import { pathToFileURL } from 'node:url';

import { spawnSync } from 'node:child_process';

import pino from 'pino';

import { disconnect, prisma, waitForDatabase } from '../db.js';
import { env } from '../env.js';
import { recordAudit } from '../lib/audit.js';
import { server } from '../stellar/client.js';
import { Indexer } from '../stellar/indexer.js';

/**
 * One-command local reset (#408).
 *
 * Drops the local SQLite database, recreates the schema from
 * `prisma/schema.prisma`, then replays the configured start ledger forward on
 * testnet, printing progress until the read model is caught up.
 *
 * Usage: npm run reset:local -- [--help] [--no-reindex]
 */

type ResetOptions = {
  reindex: boolean;
  help: boolean;
};

function parseArgs(argv: readonly string[]): ResetOptions {
  const opts: ResetOptions = { reindex: true, help: false };
  for (const arg of argv) {
    if (arg === '--help' || arg === '-h') opts.help = true;
    else if (arg === '--no-reindex') opts.reindex = false;
    else throw new Error(`Unknown argument: ${arg}`);
  }
  return opts;
}

function usage(): string {
  return [
    'Reset the local database and reindex from INDEXER_START_LEDGER on testnet.',
    '',
    'Usage: npm run reset:local -- [options]',
    '',
    'Options:',
    '  --no-reindex   Drop and recreate the database, but skip reindexing',
    '  --help, -h     Show this help',
    '',
    'Environment:',
    '  DATABASE_URL          Must point at a local SQLite database',
    '  STELLAR_NETWORK       Must be testnet (default)',
    '  INDEXER_START_LEDGER  Ledger to replay from (required for a full reset)',
  ].join('\n');
}

function assertLocalTestnet(): void {
  if (env.NODE_ENV === 'production') {
    throw new Error('reset-local refuses to run with NODE_ENV=production');
  }
  if (!/^(file:|sqlite:)/i.test(env.DATABASE_URL) && !env.DATABASE_URL.startsWith('./')) {
    throw new Error(
      'reset-local only drops a local SQLite database; DATABASE_URL points at a remote database',
    );
  }
  if (env.STELLAR_NETWORK !== 'testnet') {
    throw new Error(`reset-local only reindexes testnet (STELLAR_NETWORK=${env.STELLAR_NETWORK})`);
  }
}

function resetSchema(): void {
  console.log('==> Dropping the local database and recreating the schema...');
  const result = spawnSync(
    'npx',
    ['prisma', 'db', 'push', '--force-reset', '--accept-data-loss', '--skip-generate'],
    { env: process.env, stdio: 'inherit' },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`prisma db push --force-reset failed with exit code ${result.status}`);
  }
}

async function reindex(): Promise<void> {
  const log = pino({ level: env.LOG_LEVEL });
  const indexer = new Indexer(log);
  await indexer.start();
  try {
    console.log(
      `==> Reindexing testnet from ledger ${env.INDEXER_START_LEDGER} (press Ctrl-C to stop)...`,
    );
    let lastReported = -1;
    let stalled = 0;
    for (;;) {
      const [latest, state] = await Promise.all([
        server.getLatestLedger(),
        prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } }),
      ]);
      const lag = Math.max(0, latest.sequence - state.lastLedger);
      if (state.lastLedger !== lastReported) {
        lastReported = state.lastLedger;
        stalled = 0;
        const total = Math.max(1, latest.sequence - env.INDEXER_START_LEDGER);
        const done = Math.min(total, Math.max(0, state.lastLedger - env.INDEXER_START_LEDGER));
        const pct = Math.min(100, Math.round((done / total) * 100));
        console.log(
          `    indexed through ledger ${state.lastLedger} / latest ${latest.sequence} ` +
            `(${pct}%, lag ${lag})`,
        );
      } else {
        stalled += 1;
      }
      if (state.gap) {
        throw new Error(
          'Indexer cursor fell outside the RPC retention window; choose a more recent INDEXER_START_LEDGER',
        );
      }
      if (lag === 0) break;
      if (stalled >= 5) {
        throw new Error(
          `Indexer made no progress for 5 cycles at ledger ${state.lastLedger} (lag ${lag})`,
        );
      }
      await indexer.tick();
    }
    console.log('==> Reindex complete.');
  } finally {
    await indexer.stop();
  }
}

export async function resetLocal(
  opts: ResetOptions = { reindex: true, help: false },
): Promise<void> {
  if (opts.help) {
    console.log(usage());
    return;
  }
  assertLocalTestnet();
  resetSchema();
  await waitForDatabase();
  if (opts.reindex) await reindex();
  await recordAudit({
    action: 'ops.reset_local',
    target: 'database',
    details: {
      startLedger: env.INDEXER_START_LEDGER,
      network: env.STELLAR_NETWORK,
      reindexed: opts.reindex,
    },
  });
  console.log('==> Local environment reset complete.');
}

async function main(): Promise<void> {
  const opts = parseArgs(process.argv.slice(2));
  await resetLocal(opts);
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main()
    .catch((err: unknown) => {
      console.error(err instanceof Error ? err.message : err);
      process.exitCode = 1;
    })
    .finally(() => disconnect());
}
