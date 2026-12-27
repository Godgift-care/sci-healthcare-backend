import { pathToFileURL } from 'node:url';
import { parseArgs } from 'node:util';

import type { FastifyBaseLogger } from 'fastify';
import pino from 'pino';

import { disconnect, prisma, waitForDatabase } from '../db.js';
import { env, INDEXED_CONTRACTS } from '../env.js';
import { server } from '../stellar/client.js';
import { decodeEvent } from '../stellar/events.js';
import { recordFailure } from '../stellar/failed.js';
import { Indexer } from '../stellar/indexer.js';
import { collectEvents } from '../stellar/paging.js';
import { createServer } from '../stellar/rpc-pool.js';

/**
 * Replays contract events in a ledger range through the projection pipeline
 * for debugging (#458).
 *
 * Unlike `indexer:backfill`, this command deliberately leaves `IndexerState`
 * untouched: the cursor stays where the live indexer left it, so replaying an
 * old range to inspect a projection does not make the indexer skip forward or
 * back. Projection handlers are idempotent upserts keyed by on-chain id, so a
 * replay is safe to run against a populated read model.
 */
export type ReplayOptions = {
  from: number;
  to?: number | undefined;
  dryRun?: boolean | undefined;
  log?: FastifyBaseLogger | undefined;
  indexer?: Indexer | undefined;
};

export type ReplayResult = {
  from: number;
  to: number;
  dryRun: boolean;
  processed: number;
  applied: number;
  skipped: number;
  failed: number;
};

const contractIds = (): readonly string[] =>
  process.env.SPONSOR_CONTRACT_ID && !INDEXED_CONTRACTS.includes(process.env.SPONSOR_CONTRACT_ID)
    ? [...INDEXED_CONTRACTS, process.env.SPONSOR_CONTRACT_ID]
    : INDEXED_CONTRACTS;

export async function replayRange(opts: ReplayOptions): Promise<ReplayResult> {
  const log: FastifyBaseLogger = opts.log ?? pino({ level: env.LOG_LEVEL });
  const dryRun = opts.dryRun ?? false;

  await waitForDatabase();
  const health = await server.getHealth();
  const from = opts.from;
  const to = opts.to ?? health.latestLedger;
  if (!Number.isInteger(from) || from < 0) {
    throw new Error('--from <ledger> is required (non-negative integer)');
  }
  if (!Number.isInteger(to) || to < from) {
    throw new Error(`--to must be an integer >= --from (${from})`);
  }

  const archive = env.INDEXER_ARCHIVE_RPC_URL ? createServer(env.INDEXER_ARCHIVE_RPC_URL) : null;
  if (from < health.oldestLedger && !archive) {
    throw new Error(
      `--from ${from} is older than the RPC's oldest available ledger ${health.oldestLedger}. ` +
        'Set INDEXER_ARCHIVE_RPC_URL to a provider that retains this history.',
    );
  }

  const indexer = opts.indexer ?? new Indexer(log);
  let startLedger = from;
  let processed = 0;
  let applied = 0;
  let skipped = 0;
  let failed = 0;

  log.info(
    { from, to, oldestLedger: health.oldestLedger, dryRun, archiveRpcConfigured: archive !== null },
    'event replay starting',
  );

  while (startLedger <= to) {
    const useArchive = startLedger < health.oldestLedger;
    const source = useArchive ? archive : server;
    if (!source) throw new Error('No RPC source configured for the requested replay range');
    const rangeTo = useArchive ? Math.min(to, health.oldestLedger - 1) : to;
    if (rangeTo < startLedger) break;

    const { events, throughLedger, hasMore } = await collectEvents(source, {
      startLedger,
      contractIds: contractIds(),
      pageSize: env.INDEXER_PAGE_SIZE,
    });

    for (const raw of events) {
      if (raw.ledger > rangeTo) break;
      processed += 1;
      const decoded = decodeEvent(raw as never);
      if (!decoded) {
        skipped += 1;
        continue;
      }
      if (dryRun) continue;
      try {
        await indexer.applyEvent(decoded);
        applied += 1;
      } catch (err) {
        failed += 1;
        await recordFailure(prisma, raw as never, decoded, err);
        log.warn({ err, event: decoded.name, ledger: decoded.ledger }, 'replay: event skipped');
      }
    }

    if (applied > 0 && applied % 500 < events.length) {
      log.info({ applied, processed, throughLedger }, 'event replay progress');
    }

    if (!hasMore || throughLedger >= rangeTo) {
      startLedger = rangeTo + 1;
    } else {
      // Always move forward, even if a provider reports an odd cursor.
      startLedger = Math.max(throughLedger + 1, startLedger + 1);
    }
  }

  const result: ReplayResult = { from, to, dryRun, processed, applied, skipped, failed };
  log.info(result, 'event replay complete');
  return result;
}

export async function main(): Promise<void> {
  const { values } = parseArgs({
    options: {
      from: { type: 'string' },
      to: { type: 'string' },
      'dry-run': { type: 'boolean', default: false },
    },
    strict: true,
  });

  const from = Number(values.from);
  if (values.from === undefined || !Number.isInteger(from) || from < 0) {
    console.error('--from <ledger> is required (non-negative integer)');
    process.exit(1);
  }

  const to = values.to === undefined ? undefined : Number(values.to);
  if (to !== undefined && (!Number.isInteger(to) || to < from)) {
    console.error(`--to must be an integer >= --from (${from})`);
    process.exit(1);
  }

  const result = await replayRange({ from, to, dryRun: values['dry-run'] });
  console.log(JSON.stringify(result));
  await disconnect();
  process.exitCode = result.failed > 0 ? 2 : 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  main().catch(() => {
    console.error('Replay failed.');
    process.exit(1);
  });
}
