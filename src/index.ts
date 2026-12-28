import { buildApp } from './app.js';
import { auditStartupStateSafely } from './lib/ops-audit.js';
import { disconnect, waitForDatabase } from './db.js';
import { env } from './env.js';
import { beginDraining, waitForDrain } from './lib/draining.js';
import { drainHttpServer } from './lib/http-drain.js';
import { startDatabaseMaintenanceScheduler } from './lib/db-maintenance.js';
import { WebhookDispatcher } from './lib/webhooks.js';
import { Indexer } from './stellar/indexer.js';
import { buildMultiNetworkIndexer } from './stellar/multi-network.js';
import { parseIndexerNetworks } from './stellar/networks.js';
import { startTracingIfConfigured } from './tracing.js';

/**
 * SCI Healthcare API.
 *
 * Read-only by design. Every state change in this protocol is a signed
 * transaction built in the user's wallet and submitted straight to Soroban
 * RPC. This service holds no keys, signs nothing, and custodies no funds —
 * it exists to make on-chain state queryable, which the ledger alone is not.
 */
async function main(): Promise<void> {
  await waitForDatabase();
  // No-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set (#54).
  startTracingIfConfigured();

  const app = await buildApp();
  await auditStartupStateSafely(app.log);

  const networks = parseIndexerNetworks(env.INDEXER_NETWORKS, {
    databaseUrl: env.DATABASE_URL,
    pollMs: env.INDEXER_POLL_MS,
    startLedger: env.INDEXER_START_LEDGER,
  });
  const indexer =
    networks.length > 0 ? buildMultiNetworkIndexer(app.log, networks) : new Indexer(app.log);
  await indexer.start();

  // Webhook delivery runs on its own loop so a slow endpoint can never
  // hold up the cursor.
  const webhooks = new WebhookDispatcher(app.log);
  webhooks.start();
  const maintenance = startDatabaseMaintenanceScheduler({ log: app.log });

  let shuttingDown = false;

  /**
   * Stops the process in a defined order: the HTTP server stops accepting new
   * connections and drains the requests already in flight (#413), while new
   * indexer cycles stop and the cycle already in flight commits and saves its
   * cursor (each bounded by `SHUTDOWN_TIMEOUT_MS`), then the database
   * connection closes.
   *
   * The hard timer is the backstop for the whole sequence, a few seconds past
   * the indexer's own bound: a wedged socket or a stuck close must not leave
   * a deploy waiting on a process Render is about to SIGKILL anyway. Exiting
   * non-zero makes the unclean shutdown visible in the platform logs.
   */
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;

    beginDraining();
    app.log.info(
      { signal, timeoutMs: env.SHUTDOWN_TIMEOUT_MS, drainMs: env.SHUTDOWN_DRAIN_MS },
      'shutting down: marking not ready, draining connections, then finishing the current indexer cycle',
    );

    const hardExit = setTimeout(
      () => {
        app.log.error(
          { signal, timeoutMs: env.SHUTDOWN_TIMEOUT_MS + env.SHUTDOWN_DRAIN_MS + 5_000 },
          'shutdown did not complete in time; exiting forcefully',
        );
        process.exit(1);
      },
      env.SHUTDOWN_TIMEOUT_MS + env.SHUTDOWN_DRAIN_MS + 5_000,
    );
    hardExit.unref();

    try {
      maintenance.stop();
      // `/ready` is already 503. Keep the listener open for the configured
      // window so the load balancer stops routing here and in-flight requests
      // finish before `close()` waits on the remaining connections.
      await waitForDrain(env.SHUTDOWN_DRAIN_MS);
      // Then stop accepting connections and let in-flight requests finish
      // (#413) while the indexer commits its cycle: the two waits overlap.
      const draining = drainHttpServer(app, {
        graceMs: env.SHUTDOWN_TIMEOUT_MS,
        log: app.log,
      });
      await webhooks.stop();
      await indexer.stop();
      app.log.info(await draining, 'http drain finished');
      await disconnect();
      clearTimeout(hardExit);
      app.log.info({ signal }, 'shutdown complete');
      process.exit(0);
    } catch (err) {
      app.log.error({ err, signal }, 'shutdown failed; exiting');
      process.exit(1);
    }
  };

  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  await app.listen({ port: env.PORT, host: env.HOST });
  app.log.info(
    {
      network: env.STELLAR_NETWORK,
      voucher: env.VOUCHER_CONTRACT_ID,
    },
    'sci-healthcare api listening',
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
