import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { recordAdminAction } from '../lib/admin-audit.js';

const PROVIDER_A = 'GPROVIDERA'.padEnd(56, 'A');
const PROVIDER_B = 'GPROVIDERB'.padEnd(56, 'B');
const SPONSOR = 'GSPONSOR'.padEnd(56, 'S');
const FUNDER = 'GFUNDER'.padEnd(56, 'F');

const DAY = 24 * 60 * 60 * 1000;

let app: FastifyInstance;

function utcDay(offsetDays = 0): Date {
  const now = new Date();
  return new Date(
    Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) - offsetDays * DAY,
  );
}

async function get(url: string) {
  const res = await app.inject({ method: 'GET', url });
  return { status: res.statusCode, body: res.json() };
}

async function cleanup(): Promise<void> {
  await prisma.providerRating.deleteMany({
    where: { providerAddress: { in: [PROVIDER_A, PROVIDER_B] } },
  });
  await prisma.sponsorMatch.deleteMany({ where: { sponsorAddress: SPONSOR } });
  await prisma.voucher.deleteMany({
    where: { providerAddress: { in: [PROVIDER_A, PROVIDER_B] } },
  });
  await prisma.sponsor.deleteMany({ where: { address: SPONSOR } });
  await prisma.provider.deleteMany({ where: { address: { in: [PROVIDER_A, PROVIDER_B] } } });
  await prisma.adminAuditLog.deleteMany();
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(cleanup);
afterEach(cleanup);

describe('GET /v1/providers/:address/analytics (#434)', () => {
  it('returns day buckets with exact amounts and rating averages', async () => {
    await prisma.provider.create({
      data: {
        address: PROVIDER_A,
        name: 'Analytics Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: utcDay(30),
      },
    });
    const today = new Date(utcDay(0).getTime() + 12 * 60 * 60 * 1000);
    const earlier = new Date(utcDay(2).getTime() + 12 * 60 * 60 * 1000);
    await prisma.voucher.createMany({
      data: [
        {
          id: 'analytics-v1',
          funder: FUNDER,
          beneficiaryRef: 'a'.repeat(64),
          providerAddress: PROVIDER_A,
          serviceCode: 101,
          amount: '30000000',
          status: 'Settled',
          createdAt: today,
          expiresAt: new Date(today.getTime() + DAY),
        },
        {
          id: 'analytics-v2',
          funder: FUNDER,
          beneficiaryRef: 'b'.repeat(64),
          providerAddress: PROVIDER_A,
          serviceCode: 101,
          amount: '15000000',
          status: 'Funded',
          createdAt: earlier,
          expiresAt: new Date(earlier.getTime() + DAY),
        },
      ],
    });
    await prisma.providerRating.createMany({
      data: [
        {
          id: 'analytics-r1',
          providerAddress: PROVIDER_A,
          rating: 5,
          ratedAt: today,
        },
        {
          id: 'analytics-r2',
          providerAddress: PROVIDER_A,
          rating: 4,
          ratedAt: earlier,
        },
      ],
    });

    const { status, body } = await get(
      `/v1/providers/${PROVIDER_A}/analytics?days=7&granularity=day`,
    );

    expect(status).toBe(200);
    expect(body.address).toBe(PROVIDER_A);
    expect(body.series).toHaveLength(7);
    expect(body.totals).toMatchObject({
      vouchersServed: 2,
      amount: '45000000',
      settledVouchers: 1,
      settledAmount: '30000000',
      ratings: { count: 2, average: 4.5 },
    });
    const todayKey = today.toISOString().slice(0, 10);
    const todayBucket = body.series.find((point: { date: string }) => point.date === todayKey);
    expect(todayBucket).toMatchObject({
      vouchersServed: 1,
      amount: '30000000',
      settledAmount: '30000000',
      ratings: { count: 1, average: 5 },
    });
  });

  it('accepts weekly/monthly granularity aliases and sparse fill=false', async () => {
    await prisma.provider.create({
      data: {
        address: PROVIDER_A,
        name: 'Sparse Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: utcDay(365),
      },
    });
    const today = new Date(utcDay(0).getTime() + 12 * 60 * 60 * 1000);
    await prisma.voucher.create({
      data: {
        id: 'analytics-v3',
        funder: FUNDER,
        beneficiaryRef: 'c'.repeat(64),
        providerAddress: PROVIDER_A,
        serviceCode: 101,
        amount: '10000000',
        status: 'Funded',
        createdAt: today,
        expiresAt: new Date(today.getTime() + DAY),
      },
    });

    for (const granularity of ['weekly', 'monthly']) {
      const { status, body } = await get(
        `/v1/providers/${PROVIDER_A}/analytics?granularity=${granularity}&fill=false`,
      );
      expect(status).toBe(200);
      expect(body.series).toHaveLength(1);
      expect(body.totals.vouchersServed).toBe(1);
    }
  });

  it('returns 404 for an unknown provider and 400 for an invalid range', async () => {
    expect((await get(`/v1/providers/${PROVIDER_A}/analytics`)).status).toBe(404);
    expect((await get(`/v1/providers/${PROVIDER_A}/analytics?days=0`)).status).toBe(400);
  });
});

describe('GET /v1/sponsors/:address/impact (#437)', () => {
  it('totals matched amounts, distinct beneficiaries and country distribution', async () => {
    await prisma.provider.createMany({
      data: [
        {
          address: PROVIDER_A,
          name: 'Lagos Clinic',
          country: 'NG',
          status: 'Active',
          registeredAt: utcDay(20),
        },
        {
          address: PROVIDER_B,
          name: 'Accra Clinic',
          country: 'GH',
          status: 'Active',
          registeredAt: utcDay(20),
        },
      ],
    });
    await prisma.sponsor.create({
      data: { address: SPONSOR, firstSeenAt: utcDay(10) },
    });
    await prisma.voucher.createMany({
      data: [
        {
          id: 'impact-orig-1',
          funder: FUNDER,
          beneficiaryRef: '1'.repeat(64),
          providerAddress: PROVIDER_A,
          serviceCode: 101,
          amount: '1000',
          status: 'Settled',
          createdAt: utcDay(3),
          expiresAt: utcDay(2),
        },
        {
          id: 'impact-match-1',
          funder: SPONSOR,
          beneficiaryRef: '1'.repeat(64),
          providerAddress: PROVIDER_A,
          serviceCode: 101,
          amount: '500',
          status: 'Settled',
          createdAt: utcDay(3),
          expiresAt: utcDay(2),
        },
        {
          id: 'impact-orig-2',
          funder: FUNDER,
          beneficiaryRef: '2'.repeat(64),
          providerAddress: PROVIDER_B,
          serviceCode: 101,
          amount: '1400',
          status: 'Settled',
          createdAt: utcDay(3),
          expiresAt: utcDay(2),
        },
        {
          id: 'impact-match-2',
          funder: SPONSOR,
          beneficiaryRef: '2'.repeat(64),
          providerAddress: PROVIDER_B,
          serviceCode: 101,
          amount: '700',
          status: 'Settled',
          createdAt: utcDay(3),
          expiresAt: utcDay(2),
        },
        {
          id: 'impact-orig-3',
          funder: FUNDER,
          beneficiaryRef: '2'.repeat(64),
          providerAddress: PROVIDER_A,
          serviceCode: 101,
          amount: '600',
          status: 'Settled',
          createdAt: utcDay(1),
          expiresAt: utcDay(0),
        },
        {
          id: 'impact-match-3',
          funder: SPONSOR,
          beneficiaryRef: '2'.repeat(64),
          providerAddress: PROVIDER_A,
          serviceCode: 101,
          amount: '300',
          status: 'Settled',
          createdAt: utcDay(1),
          expiresAt: utcDay(0),
        },
      ],
    });
    await prisma.sponsorMatch.createMany({
      data: [
        {
          matchedVoucherId: 'impact-match-1',
          originalVoucherId: 'impact-orig-1',
          sponsorAddress: SPONSOR,
          providerAddress: PROVIDER_A,
          serviceCode: 101,
          amount: '500',
          matchedAt: utcDay(3),
        },
        {
          matchedVoucherId: 'impact-match-2',
          originalVoucherId: 'impact-orig-2',
          sponsorAddress: SPONSOR,
          providerAddress: PROVIDER_B,
          serviceCode: 101,
          amount: '700',
          matchedAt: utcDay(3),
        },
        {
          matchedVoucherId: 'impact-match-3',
          originalVoucherId: 'impact-orig-3',
          sponsorAddress: SPONSOR,
          providerAddress: PROVIDER_A,
          serviceCode: 101,
          amount: '300',
          matchedAt: utcDay(1),
        },
      ],
    });

    const { status, body } = await get(`/v1/sponsors/${SPONSOR}/impact`);

    expect(status).toBe(200);
    expect(body).toMatchObject({
      address: SPONSOR,
      totalMatched: '1500',
      matchCount: 3,
      beneficiariesReached: 2,
    });
    expect(body.geographicDistribution).toEqual([
      {
        country: 'NG',
        matchCount: 2,
        totalMatched: '800',
        totalMatchedDisplay: '0.0000800',
      },
      {
        country: 'GH',
        matchCount: 1,
        totalMatched: '700',
        totalMatchedDisplay: '0.0000700',
      },
    ]);
  });

  it('returns 404 for an unknown sponsor', async () => {
    expect((await get(`/v1/sponsors/${SPONSOR}/impact`)).status).toBe(404);
  });
});

describe('GET /v1/admin/audit-log (#436)', () => {
  it('returns newest-first pages with a working cursor and action filter', async () => {
    const base = utcDay(1).getTime();
    await recordAdminAction(prisma, {
      id: 'audit-1',
      action: 'parameter_change',
      actor: 'admin-a',
      target: 'registry',
      details: { parameter: 'fee_bps', from: 50, to: 75 },
      occurredAt: new Date(base),
    });
    await recordAdminAction(prisma, {
      id: 'audit-2',
      action: 'dispute_resolution',
      actor: 'admin-b',
      target: 'voucher-7',
      details: { outcome: 'Funder' },
      occurredAt: new Date(base + 1000),
    });
    await recordAdminAction(prisma, {
      id: 'audit-3',
      action: 'pause',
      actor: 'operator',
      target: 'indexer',
      details: { pausedAtLedger: 123 },
      occurredAt: new Date(base + 2000),
    });

    const first = await get('/v1/admin/audit-log?limit=2');
    expect(first.status).toBe(200);
    expect(first.body.total).toBe(3);
    expect(first.body.entries.map((entry: { id: string }) => entry.id)).toEqual([
      'audit-3',
      'audit-2',
    ]);
    expect(first.body.entries[0].details).toEqual({ pausedAtLedger: 123 });
    expect(typeof first.body.nextCursor).toBe('string');

    const second = await get(
      `/v1/admin/audit-log?limit=2&cursor=${encodeURIComponent(first.body.nextCursor)}`,
    );
    expect(second.status).toBe(200);
    expect(second.body.entries.map((entry: { id: string }) => entry.id)).toEqual(['audit-1']);
    expect(second.body.nextCursor).toBeNull();

    const filtered = await get('/v1/admin/audit-log?action=pause');
    expect(filtered.status).toBe(200);
    expect(filtered.body.entries).toHaveLength(1);
    expect(filtered.body.entries[0].action).toBe('pause');

    expect((await get('/v1/admin/audit-log?cursor=not-a-cursor')).status).toBe(400);
  });

  it('upserts replay-idempotent indexer actions by id', async () => {
    await recordAdminAction(prisma, {
      id: 'event:dispute-1',
      action: 'dispute_resolution',
      details: { outcome: 'Provider' },
      occurredAt: utcDay(0),
    });
    await recordAdminAction(prisma, {
      id: 'event:dispute-1',
      action: 'dispute_resolution',
      details: { outcome: 'Funder' },
      occurredAt: utcDay(0),
    });

    const rows = await prisma.adminAuditLog.findMany({ where: { id: 'event:dispute-1' } });
    expect(rows).toHaveLength(1);
    expect(JSON.parse(rows[0]!.details)).toEqual({ outcome: 'Funder' });
  });
});
