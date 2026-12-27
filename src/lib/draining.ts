/**
 * Rolling-restart coordination (#449).
 *
 * A process about to stop must first make `/ready` fail, then keep serving
 * long enough for load balancers to take it out of rotation, and only then
 * close its listener. Requests already in flight finish because the listener
 * stays open during the drain delay and Fastify's `close()` waits for active
 * requests.
 */

let draining = false;

/** Marks this process as draining, so readiness checks answer 503. */
export function beginDraining(): void {
  draining = true;
}

/** True once shutdown has started and the process should stop receiving traffic. */
export function isDraining(): boolean {
  return draining;
}

/** Resets the process-wide flag. Tests call this between shutdown cases. */
export function resetDraining(): void {
  draining = false;
}

/** Waits the configured drain window. A zero window resolves immediately. */
export function waitForDrain(drainMs: number): Promise<void> {
  if (!Number.isFinite(drainMs) || drainMs <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, drainMs));
}
