import type { FastifyBaseLogger } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { env } from '../env.js';
import { Indexer } from '../stellar/indexer.js';
import type { DecodedEvent } from '../stellar/events.js';

/**
 * Indexer idempotency under duplicate event delivery (#463).
 *
 * The cursor commits together with the projected rows, so a crash between the
 * writes and the commit replays the same events on restart. This test drives
 * the real handlers through `Indexer.applyEvent` with identical events and
 * compares the whole read model before and after the replay. The webhook
 * outbox is part of that state: a replay must not queue a second
 * notification for the same on-chain event.
 */

const CLINIC = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
const FUNDER = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
const REF = '72676a6f4fff92b09ab1c6368672b05112062f683014d07c9518d4141d094745';

function fakeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger;
}

function voucherEvent(
  name: string,
  id: string,
  ledger: number,
  fields: Record<string, unknown>,
): DecodedEvent {
  return {
    name,
    fields: {
      voucher_id: 1n,
      provider: CLINIC,
      ...fields,
    },
    contractId: env.VOUCHER_CONTRACT_ID,
    txHash: `tx-${id}`,
    ledger,
    ledgerClosedAt: new Date('2026-10-01T00:00:00Z'),
    id,
  };
}

function createdEvent(): DecodedEvent {
  return voucherEvent('voucher_created', 'evt-created', 7, {
    funder: FUNDER,
    beneficiary_ref: Buffer.from(REF, 'hex'),
    service_code: 101,
    amount: 30_000_000n,
    created_at: 1n,
    expires_at: 2n,
  });
}

/**
 * Every table a voucher lifecycle writes, with `@updatedAt` stripped.
 *
 * `updatedAt` says when a row was last written, not what it contains, and
 * Prisma rewrites it even when an upsert changes nothing.
 */
async function snapshot() {
  const [providers, vouchers, contractEvents, deliveries, dailyStats] = await Promise.all([
    prisma.provider.findMany({ orderBy: { address: 'asc' } }),
    prisma.voucher.findMany({ orderBy: { id: 'asc' } }),
    prisma.contractEvent.findMany({ orderBy: { id: 'asc' } }),
    prisma.webhookDelivery.findMany({ orderBy: { id: 'asc' } }),
    prisma.dailyStat.findMany({ orderBy: { date: 'asc' } }),
  ]);

  return {
    providers: providers.map(({ updatedAt: _updatedAt, ...row }) => row),
    vouchers: vouchers.map(({ updatedAt: _updatedAt, ...row }) => row),
    contractEvents,
    webhookDeliveries: deliveries,
    dailyStats: dailyStats.map(({ updatedAt: _updatedAt, ...row }) => row),
  };
}

beforeEach(async () => {
  await prisma.webhookDelivery.deleteMany();
  await prisma.receipt.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
  await prisma.contractEvent.deleteMany();
  await prisma.dailyStat.deleteMany();
});

// Leave no voucher behind: later files delete providers first, and a leftover
// voucher would make that fail on its foreign key.
afterEach(async () => {
  await prisma.webhookDelivery.deleteMany();
  await prisma.receipt.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
  await prisma.contractEvent.deleteMany();
  await prisma.dailyStat.deleteMany();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('indexer idempotency under duplicate event delivery (#463)', () => {
  it('processing the same voucher_created event twice changes no table and queues one delivery', async () => {
    const indexer = new Indexer(fakeLog());
    const event = createdEvent();

    await indexer.applyEvent(event);
    const afterFirst = await snapshot();

    // A duplicate delivery of the same on-chain event.
    await indexer.applyEvent(event);
    const afterReplay = await snapshot();

    expect(afterReplay).toEqual(afterFirst);

    // The sanity checks behind the snapshot: the event really was projected
    // once, rather than both passes writing nothing.
    expect(await prisma.voucher.count()).toBe(1);
    expect(await prisma.contractEvent.count()).toBe(1);
    expect(await prisma.webhookDelivery.count()).toBe(1);
    const voucher = await prisma.voucher.findUniqueOrThrow({ where: { id: '1' } });
    expect(voucher).toMatchObject({
      funder: FUNDER,
      providerAddress: CLINIC,
      amount: '30000000',
      status: 'Funded',
    });
    const stat = await prisma.dailyStat.findFirstOrThrow();
    expect(stat).toMatchObject({ fundedCount: 1 });
  });

  it('replaying a full created → claimed → settled lifecycle produces no duplicate rows', async () => {
    const indexer = new Indexer(fakeLog());
    const events = [
      createdEvent(),
      voucherEvent('voucher_claimed', 'evt-claimed', 8, { claimed_at: 10n }),
      voucherEvent('voucher_settled', 'evt-settled', 9, { net: 29_700_000n, fee: 300_000n }),
    ];

    for (const event of events) await indexer.applyEvent(event);
    const afterFirst = await snapshot();

    // Deliver the same three events again, in the same order.
    for (const event of events) await indexer.applyEvent(event);
    const afterReplay = await snapshot();

    expect(afterReplay).toEqual(afterFirst);

    const voucher = await prisma.voucher.findUniqueOrThrow({ where: { id: '1' } });
    expect(voucher).toMatchObject({
      status: 'Settled',
      settledNet: '29700000',
      settledFee: '300000',
    });
    expect(await prisma.contractEvent.count()).toBe(3);
    // One notification per event, not one per attempt to apply it.
    expect(await prisma.webhookDelivery.count()).toBe(3);
    expect(
      await prisma.webhookDelivery.findMany({ select: { event: true, deliveredAt: true } }),
    ).toEqual(
      expect.arrayContaining([
        { event: 'voucher_created', deliveredAt: null },
        { event: 'voucher_claimed', deliveredAt: null },
        { event: 'voucher_settled', deliveredAt: null },
      ]),
    );
  });
});
