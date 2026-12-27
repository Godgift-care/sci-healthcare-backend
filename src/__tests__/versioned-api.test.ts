import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { amountKey } from '../lib/amounts.js';
import { redactBeneficiaryRef } from '../lib/log-redaction.js';

/**
 * #431 (versioned namespaces), #433 (CSV export path) and #435
 * (beneficiary history) against the real app through `app.inject()`.
 */

const CLINIC = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
const FUNDER = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
const REF = '72676a6f4fff92b09ab1c6368672b05112062f683014d07c9518d4141d094745';
const OTHER_REF = 'a'.repeat(64);
const DAY = 24 * 60 * 60 * 1000;
const BASE = Date.UTC(2026, 9, 1);

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  await prisma.receipt.deleteMany();
  await prisma.contractEvent.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
  await prisma.provider.upsert({
    where: { address: CLINIC },
    create: {
      address: CLINIC,
      name: 'Versioned Test Clinic',
      country: 'NG',
      status: 'Active',
      registeredAt: new Date(BASE - 30 * DAY),
    },
    update: {},
  });
});

async function seedVoucher(id: string, overrides: Record<string, unknown> = {}) {
  return prisma.voucher.create({
    data: {
      id,
      funder: FUNDER,
      beneficiaryRef: REF,
      providerAddress: CLINIC,
      serviceCode: 101,
      amount: '30000000',
      amountKey: amountKey('30000000'),
      status: 'Funded',
      createdAt: new Date(BASE),
      expiresAt: new Date(BASE + 30 * DAY),
      ...overrides,
    } as never,
  });
}

describe('API versioning (#431)', () => {
  it('serves /v2 with a version header and no deprecation, /v1 as before', async () => {
    const v2 = await app.inject({ method: 'GET', url: '/v2/health' });
    expect(v2.statusCode).toBe(200);
    expect(v2.headers['x-api-version']).toBe('2');
    expect(v2.headers['deprecation']).toBeUndefined();

    const v1 = await app.inject({ method: 'GET', url: '/v1/health' });
    expect(v1.statusCode).toBe(200);
    expect(v1.headers['x-api-version']).toBe('1');
    expect(v1.headers['deprecation']).toBeUndefined();
    expect(v1.json()).toEqual(v2.json());

    const legacy = await app.inject({ method: 'GET', url: '/health' });
    expect(legacy.headers['deprecation']).toBe('true');
    expect(legacy.headers['link']).toBe('</v1/health>; rel="successor-version"');
  });

  it('answers the same voucher list under /v2 as under /v1', async () => {
    await seedVoucher('v431-1');
    const query = `/vouchers?funder=${FUNDER}`;
    const v1 = await app.inject({ method: 'GET', url: `/v1${query}` });
    const v2 = await app.inject({ method: 'GET', url: `/v2${query}` });
    expect(v2.statusCode).toBe(200);
    expect(v2.json()).toEqual(v1.json());
    expect(v2.headers['x-api-version']).toBe('2');
  });

  it('names the supported versions for an unsupported one instead of a bare 404', async () => {
    const res = await app.inject({ method: 'GET', url: '/v3/vouchers?funder=' + FUNDER });
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      error: 'unsupported_api_version',
      details: { requestedVersion: 'v3', supportedVersions: ['v1', 'v2'] },
    });
    expect(res.json().message).toContain('v3');
  });
});

describe('GET /v1/vouchers/export?format=csv (#433)', () => {
  it('streams the filtered vouchers as a CSV attachment with no beneficiary reference', async () => {
    await seedVoucher('exp-1');
    await seedVoucher('exp-2', { status: 'Claimed', claimedAt: new Date(BASE + DAY) });

    const res = await app.inject({
      method: 'GET',
      url: `/v1/vouchers/export?format=csv&funder=${FUNDER}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/csv');
    expect(res.headers['content-disposition']).toContain('attachment; filename="vouchers.csv"');
    expect(res.headers['cache-control']).toBe('no-store');

    const [header, ...rows] = res.body.trimEnd().split('\r\n');
    expect(header).toContain('id');
    expect(header).toContain('amountDisplay');
    expect(header).not.toContain('beneficiaryRef');
    expect(res.body).not.toContain(REF);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toContain('exp-1');
  });

  it('defaults format to csv, rejects other formats, and requires a filter', async () => {
    await seedVoucher('exp-1');
    const bare = await app.inject({ method: 'GET', url: `/v2/vouchers/export?funder=${FUNDER}` });
    expect(bare.statusCode).toBe(200);
    expect(bare.headers['content-type']).toContain('text/csv');

    const json = await app.inject({
      method: 'GET',
      url: `/v1/vouchers/export?format=json&funder=${FUNDER}`,
    });
    expect(json.statusCode).toBe(400);
    expect(json.json()).toMatchObject({ error: 'invalid_query' });

    const unfiltered = await app.inject({ method: 'GET', url: '/v1/vouchers/export?format=csv' });
    expect(unfiltered.statusCode).toBe(400);
    expect(unfiltered.json()).toMatchObject({ error: 'filter_required' });
  });

  it('accepts the list filters, including the created range and amount band', async () => {
    await seedVoucher('exp-1');
    await seedVoucher('exp-2', {
      amount: '10000000',
      amountKey: amountKey('10000000'),
      createdAt: new Date(BASE + 10 * DAY),
    });

    const byAmount = await app.inject({
      method: 'GET',
      url: `/v1/vouchers/export?format=csv&funder=${FUNDER}&minAmount=20000000`,
    });
    expect(byAmount.body).toContain('exp-1');
    expect(byAmount.body).not.toContain('exp-2');

    const byDate = await app.inject({
      method: 'GET',
      url: `/v1/vouchers/export?format=csv&funder=${FUNDER}&createdFrom=${new Date(BASE + 5 * DAY).toISOString()}`,
    });
    expect(byDate.body).toContain('exp-2');
    expect(byDate.body).not.toContain('exp-1');

    const reversed = await app.inject({
      method: 'GET',
      url: `/v1/vouchers/export?format=csv&funder=${FUNDER}&minAmount=9&maxAmount=1`,
    });
    expect(reversed.statusCode).toBe(400);
  });
});

describe('GET /beneficiaries/{address}/history (#435)', () => {
  async function seedHistory() {
    await seedVoucher('hist-1', {
      claimedAt: new Date(BASE + 2 * DAY),
      attestedAt: new Date(BASE + 3 * DAY),
    });
    await seedVoucher('hist-2', {
      status: 'Settled',
      createdAt: new Date(BASE + 10 * DAY),
      claimedAt: new Date(BASE + 11 * DAY),
      attestedAt: new Date(BASE + 12 * DAY),
      settledNet: '29700000',
      settledFee: '300000',
    });
    await prisma.receipt.create({
      data: {
        voucherId: 'hist-2',
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 101,
        amount: '29700000',
        settledAt: new Date(BASE + 20 * DAY),
      },
    });
    await prisma.contractEvent.createMany({
      data: [
        {
          id: 'hist-ev-1',
          contractId: 'C'.repeat(56),
          contract: 'voucher',
          name: 'voucher_created',
          ledger: 101,
          txHash: 'b'.repeat(64),
          closedAt: new Date(BASE + 10 * DAY),
          voucherId: 'hist-2',
          data: '{}',
        },
        {
          id: 'hist-ev-2',
          contractId: 'C'.repeat(56),
          contract: 'voucher',
          name: 'voucher_settled',
          ledger: 130,
          txHash: 'b'.repeat(64),
          closedAt: new Date(BASE + 20 * DAY),
          voucherId: 'hist-2',
          data: '{}',
        },
      ],
    });
  }

  it('returns the chronological feed for a beneficiary reference', async () => {
    await seedHistory();
    const res = await app.inject({ method: 'GET', url: `/v1/beneficiaries/${REF}/history` });
    expect(res.statusCode).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({
      address: REF,
      beneficiaryRef: REF,
      kind: 'beneficiaryRef',
      voucherCount: 2,
      settledCount: 1,
      totalSpend: '29700000',
    });
    // hist-1 has no contract events, so its funded/claimed/attested entries
    // are synthesised from the voucher row; hist-2's come from its events.
    expect(body.history.map((h: { status: string }) => h.status)).toEqual([
      'Funded',
      'Claimed',
      'Attested',
      'Funded',
      'Settled',
    ]);
    const settled = body.history.at(-1);
    expect(settled).toMatchObject({
      voucherId: 'hist-2',
      type: 'voucher_settled',
      event: 'settled',
      ledger: 130,
      providerName: 'Versioned Test Clinic',
      amountDisplay: '3.0000000',
    });
    const synthesisedFunded = body.history[0];
    expect(synthesisedFunded.ledger).toBeNull();
    expect(synthesisedFunded.txHash).toBeNull();
  });

  it('pages the feed and reverses it on request', async () => {
    await seedHistory();
    const page1 = await app.inject({
      method: 'GET',
      url: `/v1/beneficiaries/${REF}/history?limit=2`,
    });
    const first = page1.json();
    expect(first.history).toHaveLength(2);
    expect(first.nextCursor).toBeTruthy();

    const page2 = await app.inject({
      method: 'GET',
      url: `/v1/beneficiaries/${REF}/history?limit=2&cursor=${first.nextCursor}`,
    });
    expect(page2.json().history.map((h: { status: string }) => h.status)).toEqual([
      'Attested',
      'Funded',
    ]);

    const desc = await app.inject({
      method: 'GET',
      url: `/v2/beneficiaries/${REF}/history?order=desc&limit=1`,
    });
    expect(desc.json().history[0]).toMatchObject({ status: 'Settled', voucherId: 'hist-2' });

    const badCursor = await app.inject({
      method: 'GET',
      url: `/v1/beneficiaries/${REF}/history?order=desc&cursor=${first.nextCursor}`,
    });
    expect(badCursor.statusCode).toBe(400);
    expect(badCursor.json()).toMatchObject({ error: 'invalid_cursor' });
  });

  it('filters by lifecycle status and summarises with count=true', async () => {
    await seedHistory();
    const res = await app.inject({
      method: 'GET',
      url: `/v1/beneficiaries/${REF}/history?status=settled&count=true`,
    });
    const body = res.json();
    expect(body.total).toBe(1);
    expect(body.history).toEqual([expect.objectContaining({ status: 'Settled' })]);

    const bad = await app.inject({
      method: 'GET',
      url: `/v1/beneficiaries/${REF}/history?status=bogus`,
    });
    expect(bad.statusCode).toBe(400);
  });

  it('accepts a Stellar address and labels what it returned', async () => {
    await seedHistory();
    const res = await app.inject({ method: 'GET', url: `/v1/beneficiaries/${FUNDER}/history` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({
      address: FUNDER,
      beneficiaryRef: null,
      kind: 'stellarAddress',
      voucherCount: 2,
    });
  });

  it('rejects a malformed identifier and empties a well-formed unknown one', async () => {
    const bad = await app.inject({ method: 'GET', url: '/v1/beneficiaries/not-an-id/history' });
    expect(bad.statusCode).toBe(400);
    expect(bad.json()).toMatchObject({ error: 'invalid_query' });

    const empty = await app.inject({
      method: 'GET',
      url: `/v1/beneficiaries/${OTHER_REF}/history?count=true`,
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toMatchObject({ total: 0, voucherCount: 0, history: [] });
  });

  it('keeps a beneficiary reference in the history path out of request logs', () => {
    const url = `/v1/beneficiaries/${REF}/history?limit=2`;
    expect(redactBeneficiaryRef(url)).toBe('/v1/beneficiaries/%5Bredacted%5D/history?limit=2');
    expect(redactBeneficiaryRef(`/v1/beneficiaries/${FUNDER}/history`)).toBe(
      `/v1/beneficiaries/${FUNDER}/history`,
    );
  });
});
