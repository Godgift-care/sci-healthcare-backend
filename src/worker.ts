import { pathToFileURL } from 'node:url';

import type { FastifyBaseLogger } from 'fastify';

import { disconnect, waitForDatabase } from './db.js';
import { env } from './env.js';
import { auditStartupStateSafely } from './lib/ops-audit.js';
import { beginDraining, waitForDrain } from './lib/draining.js';
import { startDatabaseMaintenanceScheduler } from './lib/db-maintenance.js';
import { createLogger } from './lib/logger.js';
import { Indexer } from './stellar/indexer.js';
import { buildMultiNetworkIndexer, MultiNetworkIndexer } from './stellar/multi-network.js';
import { parseIndexerNetworks } from './stellar/networks.js';
import { startTracingIfConfigured } from './tracing.js';

/**
 * The indexer on its own, with no HTTP server in the process.
 *
 * Combined mode (`src/index.ts`) is the default; this entry point is for
 * deployments that run the indexer as a separate service. Only one instance
 * actually indexes at a time — the lease in `src/stellar/lease.ts` keeps
 * every other instance in standby.
 */
export type WorkerOptions = {
  logger?: FastifyBaseLogger;
};

export async function start(opts: WorkerOptions = {}): Promise<Indexer | MultiNetworkIndexer> {
  await waitForDatabase();
  // No-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set (#54).
  startTracingIfConfigured();

  const log: FastifyBaseLogger = opts.logger ?? createLogger();
  await auditStartupStateSafely(log);
  const networks = parseIndexerNetworks(env.INDEXER_NETWORKS, {
    databaseUrl: env.DATABASE_URL,
    pollMs: env.INDEXER_POLL_MS,
    startLedger: env.INDEXER_START_LEDGER,
  });
  const indexer = networks.length > 0 ? buildMultiNetworkIndexer(log, networks) : new Indexer(log);

  // Webhook delivery is its own service (src/webhook-worker.ts, #511): the
  // indexer only writes outbox rows inside its transactions.
  const maintenance = startDatabaseMaintenanceScheduler({ log });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    beginDraining();
    log.info({ signal }, 'shutting down indexer: draining then finishing the current cycle');
    try {
      maintenance.stop();
      await waitForDrain(env.SHUTDOWN_DRAIN_MS);
      await indexer.stop();
      await disconnect();
      log.info({ signal }, 'indexer shutdown complete');
      process.exit(0);
    } catch (err) {
      log.error({ err, signal }, 'indexer shutdown failed; exiting');
      process.exit(1);
    }
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await indexer.start();
  log.info({ network: env.STELLAR_NETWORK }, 'sci-healthcare indexer running');
  return indexer;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  start().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
