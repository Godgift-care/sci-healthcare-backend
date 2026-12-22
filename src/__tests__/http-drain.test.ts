import type { FastifyInstance } from 'fastify';
import { afterEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { drainHttpServer, isDraining, resetDrainingState } from '../lib/http-drain.js';

/**
 * Graceful HTTP draining (#413).
 *
 * The property under test is the one a deploy depends on: a request that was
 * already accepted finishes with its real response while the process stops
 * accepting new connections, and the wait never exceeds the grace window.
 */

let app: FastifyInstance | null = null;

/** An app listening on an ephemeral port, with two deliberately slow routes. */
async function listening(): Promise<{ app: FastifyInstance; baseUrl: string }> {
  const instance = await buildApp({ logger: false });
  instance.get('/slow-finish', async () => {
    await new Promise((resolve) => setTimeout(resolve, 300));
    return { ok: true };
  });
  instance.get('/slow-never', async () => {
    await new Promise((resolve) => setTimeout(resolve, 5_000));
    return { ok: true };
  });
  await instance.listen({ port: 0, host: '127.0.0.1' });
  const address = instance.server.address();
  if (address === null || typeof address === 'string') throw new Error('no listening port');
  app = instance;
  return { app: instance, baseUrl: `http://127.0.0.1:${address.port}` };
}

afterEach(async () => {
  resetDrainingState();
  if (app?.server.listening) app.server.closeAllConnections();
  await app?.close().catch(() => undefined);
  app = null;
});

describe('drainHttpServer (#413)', () => {
  it('finishes an in-flight request while refusing new connections', async () => {
    const { app: instance, baseUrl } = await listening();

    const slow = fetch(`${baseUrl}/slow-finish`).then(async (res) => ({
      status: res.status,
      body: await res.json(),
    }));

    // Let the request reach the handler before the drain starts.
    await new Promise((resolve) => setTimeout(resolve, 100));

    const draining = drainHttpServer(instance, { graceMs: 2_000 });
    expect(isDraining()).toBe(true);

    await expect(slow).resolves.toEqual({ status: 200, body: { ok: true } });
    const outcome = await draining;
    expect(outcome.drained).toBe(true);
    expect(outcome.waitedMs).toBeLessThan(2_000);

    // The listener is gone, so a new connection is refused rather than queued.
    await expect(fetch(`${baseUrl}/slow-finish`)).rejects.toThrow();
  });

  it('gives up at the grace window and closes what is left', async () => {
    const { app: instance, baseUrl } = await listening();

    const stuck = fetch(`${baseUrl}/slow-never`).catch(() => 'aborted');
    await new Promise((resolve) => setTimeout(resolve, 100));

    const outcome = await drainHttpServer(instance, { graceMs: 50 });
    expect(outcome.drained).toBe(false);
    // The abandoned connection is destroyed, not left holding the process.
    await expect(stuck).resolves.toBe('aborted');
  });

  it('makes /ready report draining while the shutdown is in progress', async () => {
    const { app: instance } = await listening();
    // Starts the shutdown (and the draining flag) without waiting for it.
    const draining = drainHttpServer(instance, { graceMs: 500 });

    const res = await instance.inject({ method: 'GET', url: '/v1/ready' });
    expect(res.statusCode).toBe(503);
    expect(res.json()).toEqual({ status: 'draining', checks: { draining: true } });

    await draining;
  });
});
