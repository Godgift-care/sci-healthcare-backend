/**
 * Time-travel tests for every time-based job (#414).
 *
 * Only `Date` is faked, so the database driver keeps its real timers while the
 * clock the jobs read is moved by hand. Each job is exercised just before, at
 * and just after its boundary.
 */
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { FastifyBaseLogger } from 'fastify';

import { prisma } from '../db.js';
import { env } from '../env.js';
import { refreshDueProviderMetadata } from '../lib/provider-metadata.js';
import * as retention from '../lib/retention.js';
import { Indexer } from '../stellar/indexer.js';
import { IndexerLease } from '../stellar/lease.js';

const DAY = 24 * 60 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
const NOW = new Date('2026-06-15T12:00:00.000Z');
const at = (ms: number) => new Date(NOW.getTime() + ms);
const CLINIC = 'GTIMETRAVELCLINIC000000000000000000000000000000000000000';
const log = { info() {}, warn() {}, error() {}, debug() {} } as unknown as FastifyBaseLogger;

/** Boundary rows: a millisecond past the window, exactly on it, a millisecond inside. */
const boundary = (days: number) => ({
  expired: at(-days * DAY - 1),
  edge: at(-days * DAY),
  fresh: at(-days * DAY + 1),
});

async function clean() {
  await prisma.webhookDelivery.deleteMany({ where: { id: { startsWith: 'tt-' } } });
  await prisma.failedEvent.deleteMany({ where: { id: { startsWith: 'tt-' } } });
  await prisma.contractEvent.deleteMany({ where: { id: { startsWith: 'tt-' } } });
  await prisma.provider.deleteMany({ where: { address: CLINIC } });
}

beforeEach(async () => {
  await clean();
  vi.useFakeTimers({ toFake: ['Date'], now: NOW });
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

afterAll(clean);

async function seedDeliveries(rows: Record<string, Date>) {
  for (const [name, when] of Object.entries(rows)) {
    await prisma.webhookDelivery.create({
      data: {
        id: `tt-${name}`,
        url: 'https://example.test/hook',
        event: 'voucher_settled',
        ledger: 1,
        payload: '{}',
        nextAttemptAt: when,
        deliveredAt: when,
      },
    });
  }
}

async function seedFailures(rows: Record<string, Date>) {
  for (const [name, when] of Object.entries(rows)) {
    await prisma.failedEvent.create({
      data: {
        id: `tt-${name}`,
        name: 'voucher_settled',
        ledger: 1,
        raw: '{}',
        error: 'x',
        firstSeen: when,
        lastSeen: when,
        resolvedAt: when,
      },
    });
  }
}

const idsOf = async (rows: Promise<{ id: string }[]>) => (await rows).map((r) => r.id).sort();
const where = { id: { startsWith: 'tt-' } };

describe('webhook and failed-event retention (#142)', () => {
  it.each([30, 7])('removes only rows older than %i days', async (days) => {
    await seedDeliveries(boundary(days));
    await seedFailures(boundary(days));

    await retention.purgeExpiredOperationalData({ retentionDays: days });

    for (const rows of [
      prisma.webhookDelivery.findMany({ where }),
      prisma.failedEvent.findMany({ where }),
    ]) {
      expect(await idsOf(rows)).toEqual(['tt-edge', 'tt-fresh']);
    }
  });

  it('removes the edge row once the clock moves one millisecond on', async () => {
    await seedDeliveries(boundary(30));
    vi.setSystemTime(at(1));
    await retention.purgeExpiredOperationalData({ retentionDays: 30 });
    expect(await idsOf(prisma.webhookDelivery.findMany({ where }))).toEqual(['tt-fresh']);
  });
});

describe('contract event pruning (#275)', () => {
  it('prunes only events older than the window', async () => {
    for (const [name, closedAt] of Object.entries(boundary(90))) {
      await prisma.contractEvent.create({
        data: {
          id: `tt-${name}`,
          contractId: 'C',
          contract: 'registry',
          name: 'provider_registered',
          ledger: 1,
          txHash: 'tx',
          closedAt,
          data: '{}',
        },
      });
    }

    await retention.pruneContractEvents({ retentionDays: 90 });

    expect(await idsOf(prisma.contractEvent.findMany({ where }))).toEqual(['tt-edge', 'tt-fresh']);
  });
});

describe('the hourly retention run inside the indexer', () => {
  it('waits a full hour between runs', async () => {
    const purge = vi
      .spyOn(retention, 'purgeExpiredOperationalData')
      .mockResolvedValue({
        deletedWebhooks: 0,
        deletedFailedEvents: 0,
        deletedDeadLetters: 0,
        cutoff: NOW,
      });
    const indexer = new Indexer(log) as unknown as { purgeRetentionIfDue(): Promise<void> };

    await indexer.purgeRetentionIfDue();
    expect(purge).toHaveBeenCalledTimes(1);

    vi.setSystemTime(at(HOUR - 1));
    await indexer.purgeRetentionIfDue();
    expect(purge).toHaveBeenCalledTimes(1);

    vi.setSystemTime(at(HOUR));
    await indexer.purgeRetentionIfDue();
    expect(purge).toHaveBeenCalledTimes(2);
  });
});

describe('indexer lease TTL', () => {
  it('passes to a standby at expiry and not before', async () => {
    await prisma.indexerState.upsert({
      where: { id: 1 },
      create: { id: 1, lastLedger: 0 },
      update: { leaseOwner: null, leaseExpiresAt: null },
    });
    const holder = new IndexerLease(1000);
    const standby = new IndexerLease(1000);
    expect(await holder.acquire()).toBe(true);

    vi.setSystemTime(at(999));
    expect(await standby.acquire()).toBe(false);

    vi.setSystemTime(at(1000));
    expect(await standby.acquire()).toBe(true);
    await standby.release();
  });
});

describe('provider metadata TTL (#270)', () => {
  it('refetches once the TTL has elapsed and not before', async () => {
    await prisma.provider.create({
      data: {
        address: CLINIC,
        name: 'Time Travel Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: NOW,
        metadataUri: 'https://clinic.example.test/meta.json',
        metadataFetchedAt: NOW,
      },
    });
    const fetchImpl = vi.fn(async () => new Response(null, { status: 404 }));
    const run = () =>
      refreshDueProviderMetadata({
        log,
        fetchImpl,
        resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
      });

    vi.setSystemTime(at(env.PROVIDER_METADATA_TTL_MS - 1));
    expect(await run()).toEqual({ fetched: 0, unchanged: 0, rejected: 0 });

    vi.setSystemTime(at(env.PROVIDER_METADATA_TTL_MS));
    expect(await run()).toEqual({ fetched: 0, unchanged: 0, rejected: 1 });
  });
});
