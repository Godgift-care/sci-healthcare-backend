import type { FastifyBaseLogger, FastifyInstance } from 'fastify';

import { beginDraining, resetDraining } from './draining.js';

/**
 * Graceful HTTP draining on shutdown (#413).
 *
 * Fastify's `close()` already stops accepting new connections and waits for
 * the requests that are in flight, which is most of what a deploy needs. What
 * it does not have is a bound: one wedged request — a client that sent half a
 * body and stopped, a slow database read — keeps the promise pending until
 * the platform gives up and sends SIGKILL, and that is the deploy that looks
 * like a 502.
 *
 * So the drain is explicit and bounded: mark the process as draining (so
 * `/ready` starts refusing new traffic before the socket does), close the
 * server, wait up to `graceMs` for the in-flight requests, then destroy
 * whatever is left. A request that finishes inside the window gets its
 * response; the caller's load balancer has already been told to send new
 * traffic elsewhere.
 */

// One process-wide flag, shared with the rolling-restart delay (#449), so
// `/ready` reports draining whichever path started the shutdown.
export { isDraining } from './draining.js';

/** Marks the process as draining. Idempotent. */
export function markDraining(): void {
  beginDraining();
}

/**
 * Forgets the draining flag.
 *
 * Only tests call this: a process that has started draining does not serve
 * again, and resetting it in production would make `/ready` lie.
 */
export function resetDrainingState(): void {
  resetDraining();
}

export type DrainOutcome = {
  /** True when every in-flight request finished inside the grace window. */
  drained: boolean;
  /** How long the drain took, in milliseconds. */
  waitedMs: number;
};

export type DrainOptions = {
  /** How long to wait for in-flight requests before closing their sockets. */
  graceMs: number;
  log?: Pick<FastifyBaseLogger, 'warn'>;
};

/**
 * Drains the HTTP server, bounded by `graceMs`.
 *
 * Never rejects: a close that fails is logged and reported as a completed
 * drain, because the process is exiting either way and the caller's next step
 * (closing the database) must still run.
 */
export async function drainHttpServer(
  app: FastifyInstance,
  opts: DrainOptions,
): Promise<DrainOutcome> {
  const started = Date.now();
  markDraining();

  // Stops listening first: no new connection is accepted after this call.
  const closed = app.close().then(
    () => true as const,
    (err: unknown) => {
      opts.log?.warn({ err }, 'http server close failed');
      return true as const;
    },
  );

  // A request that finishes leaves its keep-alive socket idle. Node's
  // `close()` stops accepting new connections but can wait on a socket that
  // becomes idle after the call, so idle connections are reaped while the
  // drain runs. That lets the promise settle as soon as the last in-flight
  // response is flushed, instead of waiting out the keep-alive timeout.
  const idleSweep = setInterval(() => app.server.closeIdleConnections(), 25);
  idleSweep.unref();

  let timer: NodeJS.Timeout | undefined;
  const timedOut = await Promise.race([
    closed.then(() => false as const),
    new Promise<true>((resolve) => {
      timer = setTimeout(() => resolve(true), opts.graceMs);
      // A timer nobody is waiting on must not keep the process alive.
      timer.unref();
    }),
  ]);
  if (timer) clearTimeout(timer);
  clearInterval(idleSweep);

  if (!timedOut) return { drained: true, waitedMs: Date.now() - started };

  opts.log?.warn(
    { graceMs: opts.graceMs },
    'http drain grace window expired; closing the connections still open',
  );
  // Node 18.2+: destroys every open socket, including keep-alive and
  // hijacked ones, so `close()` can settle. Their clients get a reset, which
  // is the honest outcome after the window they were given.
  app.server.closeAllConnections();
  await Promise.race([
    closed,
    new Promise<void>((resolve) => {
      const settle = setTimeout(resolve, 1_000);
      settle.unref();
    }),
  ]);
  return { drained: false, waitedMs: Date.now() - started };
}
