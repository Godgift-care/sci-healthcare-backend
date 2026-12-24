import type { Prisma, PrismaClient } from '@prisma/client';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { MAX_EVENT_RETENTION_DAYS } from '../env.js';
import {
  archiveContractEvents,
  pruneContractEvents,
  purgeExpiredOperationalData,
} from '../lib/retention.js';
import { recordFailure, retryFailed } from '../stellar/failed.js';

describe('Operational data retention (#142)', () => {
  beforeEach(async () => {
    await prisma.webhookDelivery.deleteMany();
    await prisma.failedEvent.deleteMany();
  });

  afterAll(async () => {
    await prisma.$disconnect();
  });

  it('purges old delivered webhooks and resolved failed events while keeping recent ones', async () => {
    const now = new Date('2026-10-25T10:00:00Z');
    const day = 24 * 60 * 60 * 1000;
    const oldDate = new Date(now.getTime() - 40 * day); // 40 days ago (> 30)
    const recentDate = new Date(now.getTime() - 5 * day); // 5 days ago (< 30)

    // 1. Seed webhooks:
    // - Old delivered webhook (should be purged)
    // - Recent delivered webhook (should be kept)
    // - Old pending webhook (should be kept because it is not delivered)
    // - Recent pending webhook (should be kept)
    await prisma.webhookDelivery.createMany({
      data: [
        {
          id: 'wh-old-delivered',
          url: 'https://example.com/webhook',
          event: 'voucher_settled',
          voucherId: 'v-1',
          status: 'Settled',
          ledger: 100,
          payload: '{}',
          attempts: 1,
          nextAttemptAt: oldDate,
          deliveredAt: oldDate,
          createdAt: oldDate,
        },
        {
          id: 'wh-recent-delivered',
          url: 'https://example.com/webhook',
          event: 'voucher_settled',
          voucherId: 'v-2',
          status: 'Settled',
          ledger: 200,
          payload: '{}',
          attempts: 1,
          nextAttemptAt: recentDate,
          deliveredAt: recentDate,
          createdAt: recentDate,
        },
        {
          id: 'wh-old-pending',
          url: 'https://example.com/webhook',
          event: 'voucher_created',
          voucherId: 'v-3',
          status: 'Funded',
          ledger: 100,
          payload: '{}',
          attempts: 0,
          nextAttemptAt: oldDate,
          deliveredAt: null,
          createdAt: oldDate,
        },
        {
          id: 'wh-recent-pending',
          url: 'https://example.com/webhook',
          event: 'voucher_created',
          voucherId: 'v-4',
          status: 'Funded',
          ledger: 200,
          payload: '{}',
          attempts: 0,
          nextAttemptAt: recentDate,
          deliveredAt: null,
          createdAt: recentDate,
        },
      ],
    });

    // 2. Seed failed events:
    // - Old resolved failure (should be purged)
    // - Recent resolved failure (should be kept)
    // - Old unresolved failure (should be kept!)
    // - Recent unresolved failure (should be kept!)
    await prisma.failedEvent.createMany({
      data: [
        {
          id: 'fe-old-resolved',
          name: 'voucher_created',
          ledger: 100,
          raw: '{}',
          error: 'Transient error',
          attempts: 2,
          firstSeen: oldDate,
          lastSeen: oldDate,
          resolvedAt: oldDate,
        },
        {
          id: 'fe-recent-resolved',
          name: 'voucher_created',
          ledger: 200,
          raw: '{}',
          error: 'Transient error',
          attempts: 2,
          firstSeen: recentDate,
          lastSeen: recentDate,
          resolvedAt: recentDate,
        },
        {
          id: 'fe-old-unresolved',
          name: 'voucher_created',
          ledger: 100,
          raw: '{}',
          error: 'Unresolved error',
          attempts: 5,
          firstSeen: oldDate,
          lastSeen: oldDate,
          resolvedAt: null,
        },
        {
          id: 'fe-recent-unresolved',
          name: 'voucher_created',
          ledger: 200,
          raw: '{}',
          error: 'Unresolved error',
          attempts: 1,
          firstSeen: recentDate,
          lastSeen: recentDate,
          resolvedAt: null,
        },
      ],
    });

    const result = await purgeExpiredOperationalData({ retentionDays: 30, now });

    expect(result.deletedWebhooks).toBe(1);
    expect(result.deletedFailedEvents).toBe(1);

    // Verify remaining webhooks
    const remainingWhIds = (await prisma.webhookDelivery.findMany({ select: { id: true } })).map(
      (w) => w.id,
    );
    expect(remainingWhIds).not.toContain('wh-old-delivered');
    expect(remainingWhIds).toContain('wh-recent-delivered');
    expect(remainingWhIds).toContain('wh-old-pending');
    expect(remainingWhIds).toContain('wh-recent-pending');

    // Verify remaining failed events
    const remainingFeIds = (await prisma.failedEvent.findMany({ select: { id: true } })).map(
      (f) => f.id,
    );
    expect(remainingFeIds).not.toContain('fe-old-resolved');
    expect(remainingFeIds).toContain('fe-recent-resolved');
    expect(remainingFeIds).toContain('fe-old-unresolved');
    expect(remainingFeIds).toContain('fe-recent-unresolved');
  });

  it('stamps resolvedAt on successful retryFailed instead of hard deletion', async () => {
    const raw = {
      id: 'test-event-1',
      contractId: 'C'.repeat(56),
      ledger: 50,
      ledgerClosedAt: '2026-10-01T00:00:00Z',
      topic: ['AAAADwAAAA92b3VjaGVyX2NyZWF0ZWQA'], // symbol voucher_created
      value:
        'AAAAEQAAAAEAAAAFAAAADwAAAAZhbW91bnQAAAAAAAoAAAAAAAAAAAAAAAABycOAAAAADwAAAApjcmVhdGVkX2F0AAAAAAAFAAAAAGraLtQAAAAPAAAACmV4cGlyZXNfYXQAAAAAAAUAAAAAatovRwAAAA8AAAAMc2VydmljZV9jb2RlAAAAAwAAAGUAAAAPAAAACnZvdWNoZXJfaWQAAAAAAAUAAAAAAAAAAw==',
    };

    await recordFailure(
      prisma,
      raw as never,
      {
        id: 'test-event-1',
        name: 'voucher_created',
        ledger: 50,
        contractId: 'C'.repeat(56),
        txHash: 'a'.repeat(64),
        ledgerClosedAt: new Date(),
        fields: {},
      },
      new Error('boom'),
    );

    const initial = await prisma.failedEvent.findUniqueOrThrow({ where: { id: 'test-event-1' } });
    expect(initial.resolvedAt).toBeNull();

    // Retry successfully
    let applied = false;
    const res = await retryFailed(async () => {
      applied = true;
    });

    expect(applied).toBe(true);
    expect(res.recovered).toBe(1);
    expect(res.remaining).toBe(0);

    const afterRetry = await prisma.failedEvent.findUniqueOrThrow({
      where: { id: 'test-event-1' },
    });
    expect(afterRetry.resolvedAt).toBeInstanceOf(Date);

    // Re-running retryFailed should not re-attempt already resolved events
    const secondRes = await retryFailed(async () => {});
    expect(secondRes.retried).toBe(0);
  });
});

describe('ContractEvent pruning (#275)', () => {
  const PROVIDER = 'GRETENTIONCLINIC0000000000000000000000000000000000000000';
  const OLD = new Date('2020-01-01T00:00:00Z');
  const RECENT = new Date('2020-05-25T00:00:00Z');
  const NOW = new Date('2020-06-01T00:00:00Z');
  const ids = (prefix: string) => ({ id: { startsWith: prefix } });

  function event(id: string, voucherId: string | null, closedAt: Date) {
    return {
      id: `ret275-${id}`,
      contractId: 'C',
      contract: 'voucher',
      name: 'voucher_funded',
      ledger: 1,
      txHash: 'tx',
      closedAt,
      voucherId,
      data: '{}',
    };
  }

  async function voucher(id: string, status: string) {
    await prisma.voucher.create({
      data: {
        id,
        funder: 'GF',
        beneficiaryRef: 'r'.repeat(64),
        providerAddress: PROVIDER,
        serviceCode: 1,
        amount: '100',
        status,
        createdAt: OLD,
        expiresAt: NOW,
      },
    });
  }

  beforeEach(async () => {
    await prisma.contractEvent.deleteMany({ where: ids('ret275-') });
    await prisma.contractEventArchive.deleteMany({ where: ids('ret275-') });
    await prisma.voucher.deleteMany({ where: { providerAddress: PROVIDER } });
    await prisma.provider.upsert({
      where: { address: PROVIDER },
      create: {
        address: PROVIDER,
        name: 'Retention Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: OLD,
      },
      update: {},
    });
    await voucher('ret275-open', 'Claimed');
    await voucher('ret275-settled', 'Settled');
    await voucher('ret275-refunded', 'Refunded');
    await prisma.contractEvent.createMany({
      data: [
        event('open-old', 'ret275-open', OLD),
        event('settled-old-1', 'ret275-settled', OLD),
        event('settled-old-2', 'ret275-settled', OLD),
        event('settled-recent', 'ret275-settled', RECENT),
        event('refunded-old', 'ret275-refunded', OLD),
        event('none-old', null, OLD),
        event('orphan-old', 'ret275-no-such-voucher', OLD),
      ],
    });
  });

  afterAll(async () => {
    await prisma.contractEvent.deleteMany({ where: ids('ret275-') });
    await prisma.contractEventArchive.deleteMany({ where: ids('ret275-') });
    await prisma.voucher.deleteMany({ where: { providerAddress: PROVIDER } });
    await prisma.provider.deleteMany({ where: { address: PROVIDER } });
  });

  const remaining = async () =>
    (await prisma.contractEvent.findMany({ where: ids('ret275-'), select: { id: true } }))
      .map((e) => e.id.replace('ret275-', ''))
      .sort();
  const archived = async () =>
    (await prisma.contractEventArchive.findMany({ where: ids('ret275-'), select: { id: true } }))
      .map((e) => e.id.replace('ret275-', ''))
      .sort();

  it('is off by default and deletes nothing', async () => {
    for (const retentionDays of [undefined, 0, -5, Number.NaN]) {
      const res = await pruneContractEvents({
        now: NOW,
        ...(retentionDays === undefined ? {} : { retentionDays }),
      });
      expect(res).toEqual({ enabled: false, deleted: 0, batches: 0, cutoff: null });
    }
    expect(await remaining()).toHaveLength(7);
    expect(await archived()).toEqual([]);
  });

  it('prunes old events of final vouchers only, keeping open-voucher history', async () => {
    const res = await pruneContractEvents({ retentionDays: 30, now: NOW });
    expect(res.enabled).toBe(true);
    expect(res.deleted).toBe(4);
    expect(await remaining()).toEqual(['open-old', 'orphan-old', 'settled-recent']);
    expect(await archived()).toEqual([
      'none-old',
      'refunded-old',
      'settled-old-1',
      'settled-old-2',
    ]);
  });

  it('works in bounded batches and gives the same result', async () => {
    const res = await pruneContractEvents({ retentionDays: 30, now: NOW, batchSize: 2 });
    expect(res.deleted).toBe(4);
    expect(res.batches).toBeGreaterThan(1);
    expect(await remaining()).toEqual(['open-old', 'orphan-old', 'settled-recent']);
    expect(await archived()).toHaveLength(4);
    // A second run has nothing left to do.
    expect((await pruneContractEvents({ retentionDays: 30, now: NOW, batchSize: 2 })).deleted).toBe(
      0,
    );
    expect(await archived()).toHaveLength(4);
  });
});

describe('ContractEvent archival (#457)', () => {
  const PROVIDER = 'GRETENTIONARCHIVE0000000000000000000000000000000000000';
  const NOW = new Date('2026-06-01T00:00:00.000Z');
  const DAY = 24 * 60 * 60 * 1000;
  const prefix = 'ret457-';
  const ids = () => ({ id: { startsWith: prefix } });

  function event(id: string, closedAt: Date, voucherId: string | null, ledger = 1) {
    return {
      id: `${prefix}${id}`,
      contractId: 'CARCHIVE',
      contract: voucherId === null ? 'registry' : 'voucher',
      name: voucherId === null ? 'provider_registered' : 'voucher_settled',
      ledger,
      txHash: `tx-${id}`,
      closedAt,
      voucherId,
      data: JSON.stringify({ event: id, ledger }),
    };
  }

  async function voucher(id: string, status: string) {
    await prisma.voucher.create({
      data: {
        id: `${prefix}${id}`,
        funder: 'GF',
        beneficiaryRef: 'r'.repeat(64),
        providerAddress: PROVIDER,
        serviceCode: 1,
        amount: '100',
        status,
        createdAt: new Date(NOW.getTime() - 100 * DAY),
        expiresAt: NOW,
      },
    });
  }

  beforeEach(async () => {
    vi.restoreAllMocks();
    await prisma.contractEvent.deleteMany({ where: ids() });
    await prisma.contractEventArchive.deleteMany({ where: ids() });
    await prisma.voucher.deleteMany({ where: { providerAddress: PROVIDER } });
    await prisma.provider.upsert({
      where: { address: PROVIDER },
      create: {
        address: PROVIDER,
        name: 'Archive Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(NOW.getTime() - 100 * DAY),
      },
      update: {},
    });
    await voucher('final', 'Settled');
    await voucher('open', 'Claimed');
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await prisma.contractEvent.deleteMany({ where: ids() });
    await prisma.contractEventArchive.deleteMany({ where: ids() });
    await prisma.voucher.deleteMany({ where: { providerAddress: PROVIDER } });
    await prisma.provider.deleteMany({ where: { address: PROVIDER } });
  });

  const hotIds = async () =>
    (await prisma.contractEvent.findMany({ where: ids(), select: { id: true } }))
      .map((e) => e.id.slice(prefix.length))
      .sort();
  const coldIds = async () =>
    (await prisma.contractEventArchive.findMany({ where: ids(), select: { id: true } }))
      .map((e) => e.id.slice(prefix.length))
      .sort();

  /** A client whose atomic archive transaction fails at one step. */
  function failingClient(step: 'copy' | 'delete'): PrismaClient {
    const decorate = (tx: Prisma.TransactionClient): Prisma.TransactionClient => {
      if (step === 'copy') {
        const archive = tx.contractEventArchive;
        return Object.assign(Object.create(tx) as Prisma.TransactionClient, {
          contractEventArchive: Object.assign(Object.create(archive) as typeof archive, {
            findMany: archive.findMany.bind(archive),
            createMany: async () => {
              throw new Error('archive write failed');
            },
          }),
        });
      }
      const events = tx.contractEvent;
      return Object.assign(Object.create(tx) as Prisma.TransactionClient, {
        contractEvent: Object.assign(Object.create(events) as typeof events, {
          deleteMany: async () => {
            throw new Error('hot delete failed');
          },
        }),
      });
    };
    return {
      contractEvent: prisma.contractEvent,
      contractEventArchive: prisma.contractEventArchive,
      voucher: prisma.voucher,
      $transaction: (fn: (tx: Prisma.TransactionClient) => Promise<unknown>, options?: unknown) =>
        prisma.$transaction(async (tx) => fn(decorate(tx)), options as never),
    } as unknown as PrismaClient;
  }

  it('validates the configured window and treats non-positive values as disabled', async () => {
    expect(MAX_EVENT_RETENTION_DAYS).toBe(365);
    for (const days of [undefined, 0, -1, Number.NaN]) {
      const res = await archiveContractEvents({
        now: NOW,
        ...(days === undefined ? {} : { retentionDays: days }),
      });
      expect(res).toEqual({ enabled: false, archived: 0, deleted: 0, batches: 0, cutoff: null });
    }
    await expect(
      archiveContractEvents({ retentionDays: MAX_EVENT_RETENTION_DAYS + 1, now: NOW }),
    ).rejects.toThrow(RangeError);
    await expect(archiveContractEvents({ retentionDays: 1.5, now: NOW })).rejects.toThrow(
      RangeError,
    );
    expect(await hotIds()).toEqual([]);
    expect(await coldIds()).toEqual([]);
  });

  it('archives older eligible events with all their fields, leaving recent and open-voucher rows hot', async () => {
    const old = new Date(NOW.getTime() - 10 * DAY);
    const boundary = new Date(NOW.getTime() - 7 * DAY); // exactly N days old: not eligible
    const recent = new Date(NOW.getTime() - 6 * DAY);
    const original = event('old-final', old, `${prefix}final`, 42);
    await prisma.contractEvent.createMany({
      data: [
        original,
        event('old-none', old, null, 43),
        event('old-open', old, `${prefix}open`, 44),
        event('boundary-final', boundary, `${prefix}final`, 45),
        event('recent-final', recent, `${prefix}final`, 46),
      ],
    });

    const res = await archiveContractEvents({ retentionDays: 7, now: NOW });
    expect(res.enabled).toBe(true);
    expect(res.archived).toBe(2);
    expect(res.deleted).toBe(2);
    expect(res.cutoff).toEqual(boundary);
    expect(await hotIds()).toEqual(['boundary-final', 'old-open', 'recent-final']);
    expect(await coldIds()).toEqual(['old-final', 'old-none']);

    const copy = await prisma.contractEventArchive.findUniqueOrThrow({
      where: { id: original.id },
    });
    expect(copy).toEqual({ ...original, closedAt: old });
  });

  it('handles empty tables and runs with no eligible rows without touching anything', async () => {
    const empty = await archiveContractEvents({ retentionDays: 30, now: NOW });
    expect(empty).toEqual({
      enabled: true,
      archived: 0,
      deleted: 0,
      batches: 0,
      cutoff: new Date(NOW.getTime() - 30 * DAY),
    });

    const old = new Date(NOW.getTime() - 40 * DAY);
    await prisma.contractEvent.createMany({
      data: [
        event('recent-only', NOW, `${prefix}final`),
        event('open-only', old, `${prefix}open`),
        event('orphan-only', old, `${prefix}missing-voucher`),
      ],
    });
    const none = await archiveContractEvents({ retentionDays: 30, now: NOW });
    expect(none).toMatchObject({ enabled: true, archived: 0, deleted: 0, batches: 1 });
    expect(await hotIds()).toEqual(['open-only', 'orphan-only', 'recent-only']);
    expect(await coldIds()).toEqual([]);
  });

  it('is idempotent across repeated runs and with pre-existing archive copies', async () => {
    const old = new Date(NOW.getTime() - 40 * DAY);
    const original = event('duplicate', old, `${prefix}final`, 7);
    await prisma.contractEvent.create({ data: original });
    await prisma.contractEventArchive.create({ data: original });

    const first = await archiveContractEvents({ retentionDays: 30, now: NOW });
    expect(first).toMatchObject({ enabled: true, archived: 0, deleted: 1 });
    expect(await hotIds()).toEqual([]);
    expect(await coldIds()).toEqual(['duplicate']);
    expect(
      await prisma.contractEventArchive.findUniqueOrThrow({ where: { id: original.id } }),
    ).toEqual(original);

    const second = await archiveContractEvents({ retentionDays: 30, now: NOW });
    expect(second).toMatchObject({ enabled: true, archived: 0, deleted: 0, batches: 0 });
    expect(await coldIds()).toEqual(['duplicate']);
  });

  it('rolls back both copy and delete when either step fails, then succeeds on retry', async () => {
    const old = new Date(NOW.getTime() - 40 * DAY);
    const rows = [event('a', old, `${prefix}final`), event('b', old, null)];
    await prisma.contractEvent.createMany({ data: rows });

    for (const step of ['copy', 'delete'] as const) {
      await expect(
        archiveContractEvents({ retentionDays: 30, now: NOW, client: failingClient(step) }),
      ).rejects.toThrow(step === 'copy' ? 'archive write failed' : 'hot delete failed');
      // No partial state: both rows remain hot and neither was archived.
      expect(await hotIds()).toEqual(['a', 'b']);
      expect(await coldIds()).toEqual([]);
    }

    const res = await archiveContractEvents({ retentionDays: 30, now: NOW });
    expect(res).toMatchObject({ enabled: true, archived: 2, deleted: 2 });
    expect(await hotIds()).toEqual([]);
    expect(await coldIds()).toEqual(['a', 'b']);
  });

  it('keeps pruneContractEvents as a backwards-compatible wrapper around archival', async () => {
    const old = new Date(NOW.getTime() - 40 * DAY);
    await prisma.contractEvent.create({ data: event('legacy', old, `${prefix}final`) });

    const res = await pruneContractEvents({ retentionDays: 30, now: NOW });
    expect(res).toEqual({
      enabled: true,
      deleted: 1,
      batches: 1,
      cutoff: new Date(NOW.getTime() - 30 * DAY),
    });
    expect(await hotIds()).toEqual([]);
    expect(await coldIds()).toEqual(['legacy']);
  });
});
