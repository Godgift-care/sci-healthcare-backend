import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { resetStatsCache } from '../routes/health.js';

/**
 * The optional-field policy in `docs/api-policy.md`, enforced across routes.
 *
 * Two halves:
 *
 * 1. A field that belongs to the response shape is always present; when it has
 *    no value it is `null`, never an omitted key.
 * 2. A field is omitted only when the request or response variant says it does
 *    not exist (for example `?fields=`, `?include=`, `total` without
 *    `?count=true`, or a field that only one pagination mode has).
 */

const CLINIC = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
const SECOND_CLINIC = 'GDRHSGBLCHN4DNXQMIHWR3XJH4JM4ZNEIZGURNG42KSQVYULDW3PQH3I';
const FUNDER = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
const ATTESTER = 'GOPTIONALT'.padEnd(56, 'A');
const SPONSOR_A = 'GDFEKR6EXP5WZERLLVT7FE5ZT7W7VRMG63ZBW2DXIXYNXISXJBSXEMWO';
const SPONSOR_B = 'GCSMG45VZYIB7UEYBHPRAUIAFB7AVCCUET33EC74Y6CSRFANXC47PP2A';
const REF = '72676a6f4fff92b09ab1c6368672b05112062f683014d07c9518d4141d094745';
const EMPTY_REF = 'b'.repeat(64);
const DAY = 24 * 60 * 60 * 1000;
const CONTRACT = `C${'O'.repeat(55)}`;

let app: FastifyInstance;
let testClientId = 3000;

function nextTestClientIp(): string {
  const id = ++testClientId;
  return `10.${(id >>> 16) & 255}.${(id >>> 8) & 255}.${id & 255}`;
}

async function get(url: string) {
  const res = await app.inject({
    method: 'GET',
    url,
    headers: { 'x-forwarded-for': nextTestClientIp() },
  });
  return { status: res.statusCode, body: res.json() };
}

async function clear() {
  await prisma.sponsorMatch.deleteMany();
  await prisma.sponsorBudgetEvent.deleteMany();
  await prisma.sponsor.deleteMany();
  await prisma.attester.deleteMany();
  await prisma.providerStatusChange.deleteMany();
  await prisma.servicePriceChange.deleteMany();
  await prisma.receipt.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
  await prisma.deployment.deleteMany();
  await prisma.governanceEvent.deleteMany();
}

async function seed() {
  const now = Date.now();
  await prisma.provider.create({
    data: {
      address: CLINIC,
      name: 'Policy Clinic',
      country: 'NG',
      status: 'Active',
      registeredAt: new Date(now - 5 * DAY),
      metadata: JSON.stringify({
        name: 'Policy Clinic',
        location: { lat: 6.5244, lng: 3.3792 },
      }),
      services: {
        create: [{ id: `${CLINIC}:101`, code: 101, label: 'Consult', price: '3000000' }],
      },
    },
  });
  await prisma.providerStatusChange.create({
    data: {
      id: 'policy-status-1',
      providerAddress: CLINIC,
      status: 'Active',
      reasonCode: null,
      ledger: 10,
      changedAt: new Date(now - 5 * DAY),
    },
  });
  await prisma.provider.create({
    data: {
      address: SECOND_CLINIC,
      name: 'Policy Second Clinic',
      country: 'KE',
      status: 'Pending',
      registeredAt: new Date(now - DAY),
    },
  });

  const base = {
    funder: FUNDER,
    beneficiaryRef: REF,
    providerAddress: CLINIC,
    serviceCode: 101,
    amount: '3000000',
  };
  await prisma.voucher.createMany({
    data: [
      {
        ...base,
        id: 'opt-1',
        status: 'Funded',
        createdAt: new Date(now - 3 * DAY),
        expiresAt: new Date(now + DAY),
      },
      {
        ...base,
        id: 'opt-2',
        status: 'Settled',
        createdAt: new Date(now - 2 * DAY),
        expiresAt: new Date(now + 2 * DAY),
        settledNet: '2970000',
        settledFee: '30000',
      },
      {
        ...base,
        id: 'opt-3',
        status: 'Settled',
        createdAt: new Date(now - DAY),
        expiresAt: new Date(now + 3 * DAY),
        settledNet: '2970000',
        settledFee: '30000',
      },
    ],
  });
  await prisma.receipt.createMany({
    data: [
      {
        voucherId: 'opt-2',
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 101,
        amount: '3000000',
        settledAt: new Date(now - 2 * DAY),
      },
      {
        voucherId: 'opt-3',
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 101,
        amount: '3000000',
        settledAt: new Date(now - DAY),
      },
    ],
  });
  await prisma.sponsor.createMany({
    data: [
      { address: SPONSOR_A, firstSeenAt: new Date(now - 2 * DAY) },
      { address: SPONSOR_B, firstSeenAt: new Date(now - DAY) },
    ],
  });
  await prisma.attester.create({
    data: { address: ATTESTER, active: true, addedAt: new Date(now - DAY), removedAt: null },
  });
  await prisma.deployment.create({
    data: { type: 'registry', contractId: CONTRACT, fromLedger: 1, toLedger: null },
  });
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
}, 30_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await clear();
  await seed();
  resetStatsCache();
});

describe('optional fields: nextCursor is always present on keyed list routes', () => {
  const routes = [
    { name: 'GET /vouchers', url: `/vouchers?funder=${FUNDER}`, list: 'vouchers' },
    { name: 'GET /providers', url: '/providers', list: 'providers' },
    { name: 'GET /receipts', url: `/receipts?beneficiaryRef=${REF}`, list: 'receipts' },
    { name: 'GET /sponsors', url: '/sponsors', list: 'sponsors' },
  ] as const;

  for (const { name, url, list } of routes) {
    it(`${name} returns nextCursor: null on the last offset and cursor page`, async () => {
      const separator = url.includes('?') ? '&' : '?';

      const lastPage = await get(url);
      expect(lastPage.status, name).toBe(200);
      expect(lastPage.body, `${name} offset last page`).toHaveProperty('nextCursor', null);
      expect(lastPage.body[list].length, name).toBeGreaterThan(1);

      const firstPage = await get(`${url}${separator}limit=1`);
      expect(typeof firstPage.body.nextCursor, `${name} first page`).toBe('string');

      const afterCursor = await get(
        `${url}${separator}limit=10&cursor=${encodeURIComponent(firstPage.body.nextCursor)}`,
      );
      expect(afterCursor.status, name).toBe(200);
      expect(afterCursor.body, `${name} cursor last page`).toHaveProperty('nextCursor', null);
    });
  }
});

describe('optional fields: absent values are null, never omitted keys', () => {
  it('keeps every nullable voucher field on a funded voucher', async () => {
    const { status, body } = await get(`/vouchers?funder=${FUNDER}`);
    expect(status).toBe(200);
    const voucher = (body.vouchers as { id: string }[]).find((v) => v.id === 'opt-1');
    expect(voucher).toBeDefined();
    for (const field of [
      'claimedAt',
      'claimedWithProof',
      'attestedAt',
      'attestedBy',
      'disputeDeadline',
      'disputeWindowSecs',
      'presenceCommitment',
      'disputeReason',
      'disputeResolvedAt',
      'disputeResolvedBy',
      'disputeOutcome',
      'settledNet',
      'settledFee',
      'matchedAmount',
      'matchedAmountDisplay',
      'matchedBy',
      'matchStatus',
      'matchedAt',
    ]) {
      expect(voucher, field).toHaveProperty(field, null);
    }

    const detail = await get('/vouchers/opt-1');
    expect(detail.status).toBe(200);
    expect(detail.body).toHaveProperty('receipt', null);
  });

  it('keeps every nullable provider and metadata field', async () => {
    const list = await get('/providers?q=Policy%20Second');
    expect(list.status).toBe(200);
    const listed = (list.body.providers as Record<string, unknown>[])[0]!;
    const detail = await get(`/providers/${SECOND_CLINIC}`);
    expect(detail.status).toBe(200);
    for (const field of [
      'statusReason',
      'metadata',
      'metadataStatus',
      'metadataError',
      'capacity',
    ]) {
      expect(listed, `list ${field}`).toHaveProperty(field, null);
      expect(detail.body, `detail ${field}`).toHaveProperty(field, null);
    }

    const history = await get(`/providers/${CLINIC}/history`);
    expect(history.status).toBe(200);
    expect((history.body.history as Record<string, unknown>[])[0]).toHaveProperty(
      'reasonCode',
      null,
    );
  });

  it('keeps nullable fields on sponsors, attesters, summaries, governance and deployments', async () => {
    const sponsors = await get('/sponsors');
    expect(sponsors.status).toBe(200);
    const sponsor = (sponsors.body.sponsors as Record<string, unknown>[]).find(
      (s) => s.address === SPONSOR_A,
    )!;
    for (const field of [
      'available',
      'availableDisplay',
      'availableAsOf',
      'matchBps',
      'capPerVoucher',
      'capPerVoucherDisplay',
      'minVoucherAmount',
      'minVoucherAmountDisplay',
      'minVoucherAgeSecs',
      'rulesAt',
    ]) {
      expect(sponsor, field).toHaveProperty(field, null);
    }

    const attesters = await get('/attesters');
    expect(attesters.status).toBe(200);
    const attester = (attesters.body.attesters as Record<string, unknown>[]).find(
      (a) => a.address === ATTESTER,
    )!;
    expect(attester).toHaveProperty('removedAt', null);

    const summary = await get(`/receipts/summary?beneficiaryRef=${EMPTY_REF}`);
    expect(summary.status).toBe(200);
    expect(summary.body).toHaveProperty('firstVisit', null);
    expect(summary.body).toHaveProperty('lastVisit', null);

    const funnel = await get('/stats/funnel');
    expect(funnel.status).toBe(200);
    expect(funnel.body).toHaveProperty('country', null);
    expect(funnel.body).toHaveProperty('clinic', null);
    expect(funnel.body.medianHours).toHaveProperty('fundedToClaimed', null);

    const governance = await get('/governance');
    expect(governance.status).toBe(200);
    for (const contract of governance.body.contracts as Record<string, unknown>[]) {
      expect(contract).toHaveProperty('contractId');
      expect(contract).toHaveProperty('currentAdmin');
      expect(contract).toHaveProperty('pendingAdmin');
    }

    const deployments = await get('/deployments');
    expect(deployments.status).toBe(200);
    const deployment = (deployments.body.deployments as Record<string, unknown>[]).find(
      (d) => d.contractId === CONTRACT,
    )!;
    expect(deployment).toHaveProperty('toLedger', null);
  });
});

describe('optional fields: request-only fields are omitted when not applicable', () => {
  it('omits total unless count=true, and includes it with the value when asked', async () => {
    const plain = await get(`/vouchers?funder=${FUNDER}`);
    expect(plain.body).not.toHaveProperty('total');
    const counted = await get(`/vouchers?funder=${FUNDER}&count=true`);
    expect(counted.body).toHaveProperty('total', 3);

    expect((await get('/providers')).body).not.toHaveProperty('total');
    expect((await get(`/receipts?beneficiaryRef=${REF}`)).body).not.toHaveProperty('total');
    expect((await get('/services')).body).not.toHaveProperty('total');
  });

  it('omits an embed that was not requested, and keeps a requested null embed', async () => {
    const plain = await get(`/vouchers?funder=${FUNDER}&limit=10`);
    expect((plain.body.vouchers as Record<string, unknown>[])[0]).not.toHaveProperty('receipt');

    const included = await get(`/vouchers?funder=${FUNDER}&limit=10&include=receipt`);
    const funded = (included.body.vouchers as Record<string, unknown>[]).find(
      (v) => v.id === 'opt-1',
    )!;
    expect(funded).toHaveProperty('receipt', null);
  });

  it('omits distanceKm without near and nextCursor for the offset-only near mode', async () => {
    const plain = await get('/providers');
    expect((plain.body.providers as Record<string, unknown>[])[0]).not.toHaveProperty('distanceKm');

    const near = await get('/providers?near=6.5244,3.3792&radiusKm=5');
    expect(near.status).toBe(200);
    expect((near.body.providers as Record<string, unknown>[])[0]).toHaveProperty('distanceKm');
    expect(near.body).not.toHaveProperty('nextCursor');
  });

  it('omits beneficiaryRef from clinic-view and single-receipt responses only', async () => {
    const clinic = await get(`/receipts?provider=${CLINIC}`);
    expect(clinic.status).toBe(200);
    expect((clinic.body.receipts as Record<string, unknown>[])[0]).not.toHaveProperty(
      'beneficiaryRef',
    );

    const patient = await get(`/receipts?beneficiaryRef=${REF}`);
    expect(patient.status).toBe(200);
    expect((patient.body.receipts as Record<string, unknown>[])[0]).toHaveProperty(
      'beneficiaryRef',
      REF,
    );

    const single = await get('/receipts/opt-2');
    expect(single.status).toBe(200);
    expect(single.body).not.toHaveProperty('beneficiaryRef');
  });

  it('omits fields the client projected away with ?fields=', async () => {
    const sparse = await get(`/vouchers?funder=${FUNDER}&fields=id`);
    expect(sparse.status).toBe(200);
    expect(Object.keys((sparse.body.vouchers as Record<string, unknown>[])[0]!)).toEqual(['id']);
  });

  it('omits error details when there is nothing structured to attach', async () => {
    const notFound = await get('/vouchers/does-not-exist');
    expect(notFound.status).toBe(404);
    expect(notFound.body).not.toHaveProperty('details');

    const invalid = await get(`/vouchers?funder=${FUNDER}&fields=bogus`);
    expect(invalid.status).toBe(400);
    expect(invalid.body).toHaveProperty('details');
  });
});
