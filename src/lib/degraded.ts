import { prisma } from '../db.js';
import { env } from '../env.js';
import { server } from '../stellar/client.js';

/**
 * Read-only degraded mode for indexer lag (#389).
 *
 * When the indexer trails the chain by more than `DEGRADED_LAG_LEDGERS`, the
 * API stops pretending the data is current: normal reads carry staleness
 * headers (and JSON `_meta` banner data), and the most expensive aggregate
 * routes are shed with 503 so the instance stays responsive while it catches
 * up. The check is stateless apart from a short production cache, so the
 * moment lag drops back under the threshold normal mode resumes on its own.
 */

export type DegradedStatus = {
  degraded: boolean;
  lagLedgers: number | null;
  thresholdLedgers: number;
  indexedLedger: number | null;
  latestLedger: number | null;
  banner: string | null;
};

/** Route patterns (without `/v1`) shed while degraded. */
export const SHED_ROUTES: ReadonlySet<string> = new Set([
  '/stats',
  '/stats/funnel',
  '/stats/daily',
  '/stats/disputes',
  '/countries',
  '/vouchers.csv',
  '/receipts/summary',
  '/vouchers/due',
]);

function normal(threshold: number): DegradedStatus {
  return {
    degraded: false,
    lagLedgers: null,
    thresholdLedgers: threshold,
    indexedLedger: null,
    latestLedger: null,
    banner: null,
  };
}

type CacheEntry = { at: number; lastLedger: number; status: DegradedStatus };
let cache: CacheEntry | null = null;
const CACHE_TTL_MS = 5_000;

/** Clears the short degradation cache (used by tests). */
export function resetDegradedCache(): void {
  cache = null;
}

function isTestSpy(target: { getLatestLedger: unknown }): boolean {
  const fn = target.getLatestLedger;
  return typeof fn === 'function' && 'mock' in fn;
}

/** Whether a request path is an expensive route shed during degradation. */
export function isShedPath(url: string): boolean {
  const path = url.split('?')[0]!.split('#')[0]!;
  const normalized = path.startsWith('/v1/') ? path.slice(3) : path;
  return SHED_ROUTES.has(normalized);
}

/** Reads the current lag and decides whether degraded mode is active. */
export async function degradedStatus(now: number = Date.now()): Promise<DegradedStatus> {
  const threshold = env.DEGRADED_LAG_LEDGERS;
  if (threshold <= 0) return normal(threshold);

  // Tests that do not stub the RPC must stay network-free; a test that does
  // stub it gets a fresh answer instead of sharing a cache across cases.
  const mocked = env.NODE_ENV === 'test' && isTestSpy(server);
  if (env.NODE_ENV === 'test' && !mocked) return normal(threshold);

  let indexedLedger: number;
  try {
    const state = await prisma.indexerState.findUnique({
      where: { id: 1 },
      select: { lastLedger: true },
    });
    if (!state) return normal(threshold);
    indexedLedger = state.lastLedger;
  } catch {
    // A database outage is reported elsewhere; serving normally here avoids
    // turning one failure into a spurious degraded-mode response.
    return normal(threshold);
  }

  if (
    !mocked &&
    cache !== null &&
    cache.lastLedger === indexedLedger &&
    now - cache.at < CACHE_TTL_MS
  ) {
    return cache.status;
  }

  let latestLedger: number;
  try {
    latestLedger = (await server.getLatestLedger()).sequence;
  } catch {
    return normal(threshold);
  }

  const lag = Math.max(0, latestLedger - indexedLedger);
  const degraded = lag > threshold;
  const banner = degraded
    ? `Data is stale: the indexer is ${lag} ledgers behind the chain ` +
      `(threshold ${threshold}). Some routes are temporarily unavailable.`
    : null;
  const status: DegradedStatus = {
    degraded,
    lagLedgers: lag,
    thresholdLedgers: threshold,
    indexedLedger,
    latestLedger,
    banner,
  };
  cache = { at: now, lastLedger: indexedLedger, status };
  return status;
}
