import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { disputeStatusOf } from '../lib/disputes.js';

/** `GET /disputes/{id}/timeline` (#455). */

const CLINIC = `G${'C'.repeat(55)}`;
const FUNDER = `G${'F'.repeat(55)}`;
const ADMIN = `G${'A'.repeat(55)}`;
const RESOLVED_AT = new Date('2026-03-05T00:00:00Z');

let app: FastifyInstance;

async function clear(): Promise<void> {
  await prisma.contractEvent.deleteMany();
  await prisma.receipt.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
}

async function voucher(id: string, fields: Record<string, unknown>): Promise<void> {
  await prisma.voucher.create({
    data: {
      id,
      seq: BigInt(id),
      funder: FUNDER,
      beneficiaryRef: 'b'.repeat(64),
      providerAddress: CLINIC,
      serviceCode: 101,
      amount: '30000000',
      status: 'Funded',
      createdAt: new Date('2026-03-01T00:00:00Z'),
      expiresAt: new Date('2026-04-01T00:00:00Z'),
      ...fields,
    },
  });
}

async function event(
  voucherId: string,
  name: string,
  ledger: number,
  data: string = JSON.stringify({ voucher_id: voucherId }),
  id = `${voucherId}-${ledger}-${name}`,
): Promise<void> {
  await prisma.contractEvent.create({
    data: {
      id,
      contractId: 'CVOUCHER',
      contract: 'voucher',
      name,
      ledger,
      txHash: 'a'.repeat(64),
      closedAt: new Date(Date.UTC(2026, 2, 1, 0, 0, ledger)),
      voucherId,
      data,
    },
  });
}

type Timeline = {
  disputeId: string;
  status: string;
  total: number;
  events: { id: string; name: string; data: unknown }[];
};

const get = (id: string, headers: Record<string, string> = {}) =>
  app.inject({ method: 'GET', url: `/v1/disputes/${id}/timeline`, headers });

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

beforeEach(async () => {
  await clear();
  await prisma.provider.create({
    data: {
      address: CLINIC,
      name: 'Clinic',
      country: 'NG',
      status: 'Active',
      registeredAt: new Date('2026-01-01T00:00:00Z'),
    },
  });
});

afterAll(async () => {
  await clear();
  await app.close();
  await prisma.$disconnect();
});

describe('GET /disputes/{id}/timeline', () => {
  it('lists a resolved dispute oldest first, without the rest of the voucher history', async () => {
    await voucher('7', {
      status: 'Refunded',
      disputeReason: 2,
      disputeOutcome: 'Funder',
      disputeResolvedAt: RESOLVED_AT,
      disputeResolvedBy: ADMIN,
    });
    // Inserted out of order: the ledger decides, not the insertion.
    await event('7', 'voucher_refunded', 50, undefined, '0050-2');
    await event('7', 'dispute_resolved', 50, undefined, '0050-1');
    await event('7', 'voucher_disputed', 40, '{"voucher_id":"7","reason_code":2}');
    await event('7', 'voucher_attested', 30);
    await event('7', 'voucher_claimed', 20);
    await event('7', 'voucher_created', 10);
    // Another voucher's dispute never leaks in.
    await event('8', 'voucher_disputed', 41);

    const res = await get('7');
    expect(res.statusCode).toBe(200);
    const body = res.json<Timeline>();
    expect(body).toMatchObject({
      disputeId: '7',
      status: 'Resolved',
      reason: 2,
      outcome: 'Funder',
      resolvedAt: RESOLVED_AT.toISOString(),
      resolvedBy: ADMIN,
      total: 4,
    });
    expect(body.events.map((e) => e.name)).toEqual([
      'voucher_attested',
      'voucher_disputed',
      'dispute_resolved',
      'voucher_refunded',
    ]);
    expect(body.events[1]).toEqual({
      id: '7-40-voucher_disputed',
      contract: 'voucher',
      name: 'voucher_disputed',
      ledger: 40,
      txHash: 'a'.repeat(64),
      closedAt: '2026-03-01T00:00:40.000Z',
      data: { voucher_id: '7', reason_code: 2 },
    });
  });

  it('reports an open dispute with no outcome yet', async () => {
    await voucher('7', { status: 'Disputed', disputeReason: 1 });
    await event('7', 'voucher_attested', 30);
    await event('7', 'voucher_disputed', 40);

    expect((await get('7')).json()).toMatchObject({
      status: 'Open',
      reason: 1,
      outcome: null,
      resolvedAt: null,
      resolvedBy: null,
      total: 2,
    });
  });

  it('still reports the outcome once the event log has been pruned', async () => {
    await voucher('7', {
      status: 'Settled',
      disputeReason: 1,
      disputeOutcome: 'Provider',
      disputeResolvedAt: RESOLVED_AT,
      disputeResolvedBy: ADMIN,
    });

    const res = await get('7');
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      status: 'Resolved',
      outcome: 'Provider',
      total: 0,
      events: [],
    });
  });

  it('surfaces unreadable event data as null instead of failing', async () => {
    await voucher('7', { status: 'Disputed', disputeReason: 1 });
    await event('7', 'voucher_disputed', 40, 'not json');
    expect((await get('7')).json<Timeline>().events[0]!.data).toBeNull();
  });

  it('answers 404 for an unknown voucher and for one never disputed', async () => {
    await voucher('7', { status: 'Settled' });
    await event('7', 'voucher_attested', 30);
    await event('7', 'voucher_settled', 60);

    for (const id of ['7', '999', 'not-an-id']) {
      const res = await get(id);
      expect(res.statusCode, id).toBe(404);
      expect(res.json(), id).toMatchObject({
        error: 'dispute_not_found',
        message: 'Dispute not found',
      });
    }
    const french = await get('7', { 'accept-language': 'fr' });
    expect(french.json()).toMatchObject({ message: 'Litige introuvable' });
  });

  it('never exposes the beneficiary reference', async () => {
    await voucher('7', { status: 'Disputed', disputeReason: 1 });
    await event('7', 'voucher_disputed', 40);
    expect((await get('7')).body).not.toContain('b'.repeat(64));
  });

  it('is cacheable and also served on the deprecated unversioned path', async () => {
    await voucher('7', { status: 'Disputed', disputeReason: 1 });
    const v1 = await get('7');
    const legacy = await app.inject({ method: 'GET', url: '/disputes/7/timeline' });
    expect(v1.headers['cache-control']).toContain('max-age');
    expect(legacy.json()).toEqual(v1.json());
    expect(legacy.headers.deprecation).toBe('true');
  });
});

describe('disputeStatusOf', () => {
  it.each([
    ['Attested', null, null, null],
    ['Settled', null, null, null],
    ['Disputed', 1, null, 'Open'],
    // Repaired from chain state, which does not carry the reason.
    ['Disputed', null, null, 'Open'],
    // The ruling can be projected before the settlement that follows it.
    ['Disputed', 1, 'Provider', 'Resolved'],
    ['Refunded', 1, 'Funder', 'Resolved'],
    // Reconciled past a `dispute_resolved` event that was never projected.
    ['Settled', 1, null, 'Resolved'],
  ])('%s, reason %s, outcome %s is %s', (status, disputeReason, disputeOutcome, expected) => {
    expect(disputeStatusOf({ status, disputeReason, disputeOutcome })).toBe(expected);
  });
});
