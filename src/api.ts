import { pathToFileURL } from 'node:url';

import type { FastifyInstance } from 'fastify';

import { buildApp } from './app.js';
import { disconnect, waitForDatabase } from './db.js';
import { env } from './env.js';
import { drainHttpServer } from './lib/http-drain.js';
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

  /**
   * Drains in-flight HTTP requests before the process leaves (#413).
   *
   * New connections stop at once and `/ready` turns 503, then the requests
   * already accepted get up to `SHUTDOWN_TIMEOUT_MS` to finish. The hard
   * timer is the backstop for the whole sequence, so a wedged socket cannot
   * hold a deploy open indefinitely.
   */
  const shutdown = async (signal: string): Promise<void> => {
    app.log.info(
      { signal, graceMs: env.SHUTDOWN_TIMEOUT_MS },
      'shutting down api: draining in-flight requests',
    );

    const hardExit = setTimeout(() => {
      app.log.error({ signal }, 'shutdown did not complete in time; exiting forcefully');
      process.exit(1);
    }, env.SHUTDOWN_TIMEOUT_MS + 5_000);
    hardExit.unref();

    try {
      const outcome = await drainHttpServer(app, {
        graceMs: env.SHUTDOWN_TIMEOUT_MS,
        log: app.log,
      });
      app.log.info(outcome, 'http drain finished');
      await disconnect();
      clearTimeout(hardExit);
      process.exit(0);
    } catch (err) {
      app.log.error({ err, signal }, 'shutdown failed; exiting');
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
