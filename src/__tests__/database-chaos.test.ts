import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Prisma } from '@prisma/client';
import type { rpc } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { injectDatabaseFaults, prisma, waitForDatabase } from '../db.js';
import { DATABASE_RETRY_AFTER_SECONDS } from '../lib/errors.js';
import { Indexer } from '../stellar/indexer.js';
import type { RecordedPage } from '../scripts/record-rpc-fixtures.js';

/**
 * #484 — chaos testing for database connection failures.
 *
 * `database-unavailable.test.ts` proves one outage maps to one `503`. This
 * deals failures at random into whole workloads, at the Prisma boundary every
 * query goes through, and checks the two promises that only show up under
 * load:
 *
 * - **Graceful degradation.** The API answers an unreachable database with
 *   `503 database_unavailable` and `Retry-After` — never a `500`, never a
 *   hang — and is healthy again the moment the database is.
 * - **Retry without loss.** The indexer treats a failed query as a failed
 *   cycle: nothing commits, the cursor stays, backoff retries the range, and
 *   once the faults stop the read model is identical to a run that never saw
 *   one. In particular a dropped connection is never mistaken for a bad
 *   event and dead-lettered, which would silently move the cursor past it.
 *
 * Faults are dealt by a seeded generator, so a failing seed reproduces.
 *
 * What is deliberately not modelled: a fault inside the database engine
 * after a write was accepted (a lost commit acknowledgement). Prisma reports
 * that as a failure the caller cannot tell from a rollback, and the indexer's
 * answer — replay the range through idempotent handlers — is what
 * `rpc-failover-chaos.test.ts` already holds to account.
 */

const FIXTURES_DIR = path.resolve(fileURLToPath(import.meta.url), '../fixtures/rpc-replay');
const LATEST = 105;
const PAGE_SIZE = 3;

const LOG: rpc.Api.EventResponse[] = [1, 2].flatMap((page) => {
  const raw: RecordedPage = JSON.parse(
    readFileSync(path.join(FIXTURES_DIR, `page-${page}.json`), 'utf8'),
  );
  return raw.response.events;
});

/** mulberry32: a named deterministic generator, so a seed reproduces a run. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * The connection failures a deployed Postgres actually produces, as Prisma
 * reports them: server unreachable, operation timed out, pool exhausted, and
 * a client that could not start at all.
 */
const FAULTS: readonly (() => Error)[] = [
  () =>
    new Prisma.PrismaClientKnownRequestError("Can't reach database server", {
      code: 'P1001',
      clientVersion: Prisma.prismaVersion.client,
    }),
  () =>
    new Prisma.PrismaClientKnownRequestError('Operations timed out', {
      code: 'P1008',
      clientVersion: Prisma.prismaVersion.client,
    }),
  () =>
    new Prisma.PrismaClientKnownRequestError('Timed out fetching a new connection from the pool', {
      code: 'P2024',
      clientVersion: Prisma.prismaVersion.client,
    }),
  () =>
    new Prisma.PrismaClientInitializationError(
      "Can't reach database server at `db:5432`",
      Prisma.prismaVersion.client,
    ),
];

type Chaos = { injected: number; operations: number };

/**
 * Fails each Prisma operation with probability `rate`, choosing the fault
 * from `FAULTS`. Returns the running tally, so a test can prove the chaos
 * actually happened rather than pass because it never did.
 */
function unleash(seed: number, rate: number): Chaos {
  const next = random(seed);
  const chaos: Chaos = { injected: 0, operations: 0 };
  injectDatabaseFaults(() => {
    chaos.operations += 1;
    if (next() >= rate) return null;
    chaos.injected += 1;
    return FAULTS[Math.floor(next() * FAULTS.length)]!();
  });
  return chaos;
}

/** Runs `fn` against a healthy database, whatever chaos is installed. */
async function calm<T>(fn: () => Promise<T>): Promise<T> {
  injectDatabaseFaults(null);
  return fn();
}

afterEach(() => injectDatabaseFaults(null));

afterAll(async () => {
  injectDatabaseFaults(null);
  // Leave the shared database as found: the replayed read model has vouchers
  // and receipts that would block another file's provider cleanup.
  await reset();
  await prisma.$disconnect();
});

// ---------------------------------------------------------------------------
// The indexer
// ---------------------------------------------------------------------------

/** A Soroban RPC that always answers: the only thing failing here is the database. */
function healthyRpc(): Pick<rpc.Server, 'getEvents' | 'getLatestLedger' | 'getHealth'> {
  return {
    async getHealth() {
      return { oldestLedger: 1, latestLedger: LATEST } as never;
    },
    async getLatestLedger() {
      return { sequence: LATEST } as never;
    },
    async getEvents(opts) {
      const limit = opts.limit ?? PAGE_SIZE;
      const from = opts.cursor
        ? Number.parseInt(opts.cursor.slice(1), 10)
        : LOG.filter((e) => e.ledger < (opts.startLedger ?? 0)).length;
      const events = LOG.slice(from, from + limit);
      return { events, cursor: `p${from + events.length}`, latestLedger: LATEST } as never;
    },
  };
}

function quietLog(): FastifyBaseLogger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  } as unknown as FastifyBaseLogger;
}

async function reset(): Promise<void> {
  await prisma.webhookDelivery.deleteMany();
  await prisma.receipt.deleteMany();
  await prisma.contractEvent.deleteMany();
  await prisma.failedEvent.deleteMany();
  await prisma.unhandledEvent.deleteMany();
  await prisma.contractUpgrade.deleteMany();
  await prisma.dailyStat.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
  await prisma.indexerState.upsert({
    where: { id: 1 },
    create: { id: 1, lastLedger: 99 },
    update: {
      lastLedger: 99,
      paused: false,
      leaseOwner: null,
      leaseExpiresAt: null,
      gap: false,
      gapOldestLedger: null,
      gapCursorLedger: null,
    },
  });
}

function projectionOf(row: object, ingestColumns: readonly string[] = ['updatedAt']): string {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(row)) {
    if (ingestColumns.includes(key)) continue;
    out[key] =
      typeof value === 'bigint'
        ? value.toString()
        : value instanceof Date
          ? value.toISOString()
          : value;
  }
  return JSON.stringify(out);
}

async function readModel() {
  const [providers, services, vouchers, receipts, contractEvents, dailyStats, outbox, failed] =
    await Promise.all([
      prisma.provider.findMany({ orderBy: { address: 'asc' } }),
      prisma.service.findMany({ orderBy: { id: 'asc' } }),
      prisma.voucher.findMany({ orderBy: { id: 'asc' } }),
      prisma.receipt.findMany({ orderBy: { voucherId: 'asc' } }),
      prisma.contractEvent.findMany({ orderBy: { id: 'asc' } }),
      prisma.dailyStat.findMany({ orderBy: { date: 'asc' } }),
      prisma.webhookDelivery.findMany({ orderBy: { ledger: 'asc' } }),
      prisma.failedEvent.findMany({ orderBy: { ledger: 'asc' } }),
    ]);
  return {
    providers: providers.map((row) => projectionOf(row)),
    services: services.map((row) => projectionOf(row)),
    vouchers: vouchers.map((row) => projectionOf(row)),
    receipts: receipts.map((row) => projectionOf(row)),
    contractEvents: contractEvents.map((row) => projectionOf(row, [])),
    dailyStats: dailyStats.map((row) => projectionOf(row)),
    outbox: outbox.map((o) => `${o.url}|${o.event}|${o.status}|${o.voucherId}@${o.ledger}`),
    // The alarm this file exists for: a connection failure dead-lettered as
    // if the event were bad. Must stay empty under any amount of chaos.
    failed: failed.map((row) => projectionOf(row, ['firstSeen', 'lastSeen', 'raw'])),
  };
}

type Convergence = { cycles: number; failedCycles: number; longestStreak: number };

/**
 * Cycles until the cursor reaches `LATEST`. The cursor check itself runs on
 * a calm database (and re-arms the chaos after), because it is the test's
 * own bookkeeping, not part of the workload under test.
 */
async function converge(
  indexer: Indexer,
  rearm: () => void,
  maxCycles = 200,
): Promise<Convergence> {
  let failedCycles = 0;
  let longestStreak = 0;
  let lastLedger = -1;
  for (let cycle = 1; cycle <= maxCycles; cycle += 1) {
    await indexer.tick();
    longestStreak = Math.max(longestStreak, indexer.failureStreak);
    if (indexer.failureStreak > 0) failedCycles += 1;

    const state = await calm(() => prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } }));
    // The cursor never moves backwards, whatever failed.
    expect(state.lastLedger).toBeGreaterThanOrEqual(lastLedger);
    lastLedger = state.lastLedger;
    if (state.lastLedger >= LATEST && indexer.failureStreak === 0) {
      return { cycles: cycle, failedCycles, longestStreak };
    }
    rearm();
  }
  throw new Error(`indexer stalled at ledger ${lastLedger} of ${LATEST} after ${maxCycles} cycles`);
}

async function referenceModel() {
  await calm(reset);
  await converge(
    new Indexer(quietLog(), { rpcServer: healthyRpc(), pageSize: PAGE_SIZE }),
    () => {},
  );
  return calm(readModel);
}

const SEEDS = [3, 11, 2026, 31337, 65521];
const RATE = 0.05;

describe('indexer under database chaos (#484)', () => {
  let reference: Awaited<ReturnType<typeof readModel>>;
  const totals = { injected: 0, failedCycles: 0 };

  beforeAll(async () => {
    reference = await referenceModel();
  }, 60_000);

  it('builds a reference run with nothing dead-lettered', () => {
    expect(reference.contractEvents).toHaveLength(6);
    expect(reference.failed).toEqual([]);
  });

  for (const seed of SEEDS) {
    it(
      `seed ${seed}: converges on the reference read model with nothing dead-lettered`,
      { timeout: 60_000 },
      async () => {
        await calm(reset);
        const indexer = new Indexer(quietLog(), { rpcServer: healthyRpc(), pageSize: PAGE_SIZE });

        // One generator for the whole run; `rearm` reinstalls it after each
        // calm bookkeeping read, so the fault sequence continues where it was.
        const next = random(seed);
        const chaos: Chaos = { injected: 0, operations: 0 };
        const rearm = () =>
          injectDatabaseFaults(() => {
            chaos.operations += 1;
            if (next() >= RATE) return null;
            chaos.injected += 1;
            return FAULTS[Math.floor(next() * FAULTS.length)]!();
          });
        rearm();

        const run = await converge(indexer, rearm);
        injectDatabaseFaults(null);

        expect(await readModel()).toEqual(reference);
        const state = await prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } });
        expect(state.lastLedger).toBe(LATEST);
        // A converged run ends its failure streak: backoff is over.
        expect(indexer.failureStreak).toBe(0);

        totals.injected += chaos.injected;
        totals.failedCycles += run.failedCycles;
      },
    );
  }

  it('injected faults and failed cycles on the way, so the runs proved something', () => {
    expect(totals.injected).toBeGreaterThan(0);
    expect(totals.failedCycles).toBeGreaterThan(0);
  });

  it(
    'backs off for as long as the database is down, then recovers',
    { timeout: 60_000 },
    async () => {
      await calm(reset);
      const indexer = new Indexer(quietLog(), { rpcServer: healthyRpc(), pageSize: PAGE_SIZE });

      unleash(1, 1); // every query fails
      for (let i = 1; i <= 4; i += 1) {
        expect(await indexer.tick()).toBe(0);
        expect(indexer.failureStreak).toBe(i);
      }
      const stuck = await calm(() => prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } }));
      expect(stuck.lastLedger).toBe(99);

      await converge(indexer, () => {});
      expect(indexer.failureStreak).toBe(0);
      expect(await readModel()).toEqual(reference);
    },
  );
});

// ---------------------------------------------------------------------------
// The API
// ---------------------------------------------------------------------------

describe('API under database chaos (#484)', () => {
  let app: FastifyInstance;
  let client = 0;

  const ROUTES = [
    '/v1/vouchers?status=Funded',
    '/v1/providers',
    '/v1/attesters',
    '/v1/receipts?provider=GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45',
    '/v1/sponsors',
    '/v1/services',
    '/v1/stats',
    '/v1/vouchers/1',
    '/v1/providers/GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45',
  ];

  const get = (url: string) =>
    app.inject({
      method: 'GET',
      url,
      headers: { 'x-forwarded-for': `10.253.${(client >>> 8) & 255}.${++client & 255}` },
    });

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it('answers a total outage with 503 database_unavailable and Retry-After', async () => {
    unleash(7, 1);
    for (const route of ROUTES) {
      const res = await get(route);
      // A cached read model may still answer; anything else must be the 503.
      if (res.statusCode === 200) continue;
      expect(res.statusCode, route).toBe(503);
      expect(res.json(), route).toMatchObject({ error: 'database_unavailable' });
      expect(res.headers['retry-after'], route).toBe(String(DATABASE_RETRY_AFTER_SECONDS));
      // Errors are never cached where the route is cacheable at all: the
      // next request may well succeed.
      if (res.headers['cache-control'] !== undefined) {
        expect(res.headers['cache-control'], route).toMatch(/no-store/);
      }
    }
  });

  for (const seed of [5, 42, 777]) {
    it(`seed ${seed}: an intermittent database never produces a 500`, async () => {
      const chaos = unleash(seed, 0.3);
      const statuses = new Map<number, number>();
      for (let round = 0; round < 6; round += 1) {
        for (const route of ROUTES) {
          const res = await get(route);
          statuses.set(res.statusCode, (statuses.get(res.statusCode) ?? 0) + 1);
          expect([200, 404, 503], `${route} → ${res.statusCode}: ${res.body}`).toContain(
            res.statusCode,
          );
        }
      }
      expect(chaos.injected).toBeGreaterThan(0);
      expect(statuses.get(503) ?? 0).toBeGreaterThan(0);
    });
  }

  it('is healthy again on the first request after the database returns', async () => {
    unleash(9, 1);
    await get('/v1/providers');
    injectDatabaseFaults(null);
    for (const route of ROUTES) {
      const res = await get(route);
      expect([200, 404], `${route} → ${res.statusCode}`).toContain(res.statusCode);
    }
  });

  it('keeps liveness up and reports readiness down while the database is out', async () => {
    unleash(13, 1);
    const live = await get('/health');
    expect(live.statusCode).toBe(200);
    const ready = await get('/ready');
    expect(ready.statusCode).toBe(503);
  });
});

// ---------------------------------------------------------------------------
// Start-up retry
// ---------------------------------------------------------------------------

describe('waitForDatabase under chaos (#484)', () => {
  for (const seed of [1, 2, 3]) {
    it(`seed ${seed}: keeps retrying a flapping database until it connects`, async () => {
      const next = random(seed);
      let attempts = 0;
      const sleeps: number[] = [];
      await waitForDatabase(
        {
          $connect: async () => {
            attempts += 1;
            // Fails most attempts, but always connects by the eighth.
            if (attempts < 8 && next() < 0.8) throw FAULTS[0]!();
          },
        },
        60_000,
        async (ms) => {
          sleeps.push(ms);
        },
      );
      expect(attempts).toBeGreaterThanOrEqual(1);
      // Backoff grows and is capped, so a long outage is not a tight loop.
      for (let i = 1; i < sleeps.length; i += 1) {
        expect(sleeps[i]!).toBeGreaterThanOrEqual(sleeps[i - 1]!);
        expect(sleeps[i]!).toBeLessThanOrEqual(5000);
      }
    });
  }

  it('gives up with a clear error when the database never comes back', async () => {
    let now = 0;
    const realNow = Date.now;
    Date.now = () => now;
    try {
      await expect(
        waitForDatabase(
          {
            $connect: async () => {
              throw FAULTS[3]!();
            },
          },
          10_000,
          async (ms) => {
            now += ms;
          },
        ),
      ).rejects.toThrow('Database did not become reachable within 10000ms');
    } finally {
      Date.now = realNow;
    }
  });
});
