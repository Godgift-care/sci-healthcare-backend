import { pathToFileURL } from 'node:url';

import type { FastifyBaseLogger } from 'fastify';
import pino from 'pino';

import { disconnect, waitForDatabase } from './db.js';
import { env } from './env.js';
import { WebhookDispatcher } from './lib/webhooks.js';
import { startTracingIfConfigured } from './tracing.js';

/**
 * The webhook delivery outbox on its own, with no HTTP server or indexer.
 *
 * The API and indexer only write outbox rows inside their transactions;
 * this process is the one that drains them. Running it separately lets an
 * operator scale delivery without scaling the API, and restart a stuck
 * delivery loop without interrupting reads or indexing.
 */
export type WebhookWorkerOptions = {
  logger?: FastifyBaseLogger;
};

export async function start(opts: WebhookWorkerOptions = {}): Promise<WebhookDispatcher> {
  await waitForDatabase();
  // No-op unless OTEL_EXPORTER_OTLP_ENDPOINT is set (#54).
  startTracingIfConfigured();

  const log: FastifyBaseLogger = opts.logger ?? pino({ level: env.LOG_LEVEL });
  const webhooks = new WebhookDispatcher(log);
  // The dispatcher's own timer is unref'd for embedded callers. Keep this
  // standalone process alive between delivery cycles, and release the handle
  // when the dispatcher stops.
  const keepAlive = setInterval(() => {}, 60_000);
  const stopDispatcher = webhooks.stop.bind(webhooks);
  webhooks.stop = async (): Promise<void> => {
    clearInterval(keepAlive);
    await stopDispatcher();
  };
  webhooks.start();

  let shuttingDown = false;
  const shutdown = async (signal: string): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    log.info({ signal }, 'shutting down webhook worker');
    try {
      clearInterval(keepAlive);
      await webhooks.stop();
      await disconnect();
      log.info({ signal }, 'webhook worker shutdown complete');
      process.exit(0);
    } catch (err) {
      log.error({ err, signal }, 'webhook worker shutdown failed; exiting');
      process.exit(1);
    }
  };
  process.once('SIGTERM', () => void shutdown('SIGTERM'));
  process.once('SIGINT', () => void shutdown('SIGINT'));

  log.info('sci-healthcare webhook worker running');
  return webhooks;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
  start().catch(() => {
    console.error('webhook worker failed to start');
    process.exit(1);
  });
}
