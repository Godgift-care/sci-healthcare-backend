import { pathToFileURL } from 'node:url';

import type { FastifyInstance } from 'fastify';

import { buildApp } from './app.js';
import { disconnect, waitForDatabase } from './db.js';
import { env } from './env.js';
import { auditStartupStateSafely } from './lib/ops-audit.js';
import { beginDraining, waitForDrain } from './lib/draining.js';
import { startDatabaseMaintenanceScheduler } from './lib/db-maintenance.js';
import { startTracingIfConfigured } from './tracing.js';

/**
 * The HTTP API on its own, with no indexer in the process.
 *
 * Combined mode (`src/index.ts`) is the default and is what the one-click
 * deploy uses; this entry point is for deployments that scale the API and
 * the indexer independently. The API stays read-only either way.
 */
export type ApiOptions = {
  port?: number;
  host?: string;
};

export async function start(opts: ApiOptions = {}): Promise<FastifyInstance> {
  await waitForDatabase();
  // No-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set (#54).
  startTracingIfConfigured();

  const app = await buildApp();
  await auditStartupStateSafely(app.log);
  const maintenance = startDatabaseMaintenanceScheduler({ log: app.log });

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    beginDraining();
    maintenance.stop();
    app.log.info(
      { signal, drainMs: env.SHUTDOWN_DRAIN_MS },
      'draining connections before closing api',
    );
    const hardExit = setTimeout(
      () => {
        app.log.error({ signal }, 'api shutdown did not complete in time; exiting forcefully');
        process.exit(1);
      },
      env.SHUTDOWN_TIMEOUT_MS + env.SHUTDOWN_DRAIN_MS + 5_000,
    );
    hardExit.unref();
    try {
      await waitForDrain(env.SHUTDOWN_DRAIN_MS);
      await app.close();
      await disconnect();
      clearTimeout(hardExit);
      app.log.info({ signal }, 'api shutdown complete');
      process.exit(0);
    } catch (err) {
      app.log.error({ err, signal }, 'api shutdown failed; exiting');
      process.exit(1);
    }
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  const port = opts.port ?? env.PORT;
  const host = opts.host ?? env.HOST;
  await app.listen({ port, host });
  app.log.info({ mode: 'api', port, host }, 'sci-healthcare api listening');
  return app;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  start().catch((err) => {
    console.error(err);
    process.exit(1);
  });
}
