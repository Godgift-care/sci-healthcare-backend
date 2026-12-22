import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';

/**
 * `POST /vouchers/bulk` (#432): one request for a list of voucher ids.
 *
 * The cases that matter are the ones a naive implementation gets wrong: the
 * answer must follow the order the caller sent (not database order), a
 * missing id must be reported rather than failing the whole request, and the
 * list must be bounded.
 */

const CLINIC = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
const FUNDER = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
const REF = '72676a6f4fff92b09ab1c6368672b05112062f683014d07c9518d4141d094745';

let app: FastifyInstance;

function voucher(id: string, createdAt: Date) {
  return {
    id,
    seq: BigInt(id),
    funder: FUNDER,
    beneficiaryRef: REF,
    providerAddress: CLINIC,
    serviceCode: 101,
    amount: '15000000',
    status: 'Funded',
    createdAt,
    expiresAt: new Date(createdAt.getTime() + 86_400_000),
  };
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.receipt.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
  await prisma.provider.create({
    data: {
      address: CLINIC,
      name: 'Bulk Clinic',
      country: 'NG',
      status: 'Active',
      registeredAt: new Date('2026-10-01T00:00:00.000Z'),
    },
  });
  const base = new Date('2026-11-01T00:00:00.000Z');
  await prisma.voucher.createMany({
    data: [
      voucher('1', base),
      voucher('2', new Date(base.getTime() + 1000)),
      voucher('3', new Date(base.getTime() + 2000)),
    ],
  });
});

describe('POST /v1/vouchers/bulk (#432)', () => {
  it('answers the requested vouchers in request order and lists the missing ids', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/vouchers/bulk',
      payload: { ids: ['3', 'does-not-exist', '1', '3'] },
    });

    expect(res.statusCode).toBe(200);
    const body = res.json() as {
      requested: number;
      found: number;
      missing: string[];
      vouchers: { id: string }[];
    };
    expect(body.requested).toBe(3);
    expect(body.found).toBe(2);
    expect(body.missing).toEqual(['does-not-exist']);
    expect(body.vouchers.map((v) => v.id)).toEqual(['3', '1']);
    // Same shape as the list route, so a client keeps one voucher type.
    expect(body.vouchers[0]).toMatchObject({
      amount: '15000000',
      amountDisplay: '1.5000000',
      provider: { address: CLINIC, name: 'Bulk Clinic', country: 'NG' },
    });
    expect(res.headers['cache-control']).toBe('no-store');
  });

  it('rejects an empty list, and a list over the 100-id cap', async () => {
    const empty = await app.inject({
      method: 'POST',
      url: '/v1/vouchers/bulk',
      payload: { ids: [] },
    });
    expect(empty.statusCode).toBe(400);
    expect(empty.json()).toMatchObject({ error: 'invalid_query' });

    const tooMany = await app.inject({
      method: 'POST',
      url: '/v1/vouchers/bulk',
      payload: { ids: Array.from({ length: 101 }, (_, i) => String(i + 1)) },
    });
    expect(tooMany.statusCode).toBe(400);
    expect(tooMany.json()).toMatchObject({ error: 'invalid_query' });
  });

  it('rejects a body that is not `{ ids: string[] }`', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/v1/vouchers/bulk',
      payload: { ids: '1,2,3' },
    });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'invalid_query' });
  });

  it('serves the unversioned alias with the deprecation headers', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/vouchers/bulk',
      payload: { ids: ['1'] },
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers['deprecation']).toBe('true');
    expect(String(res.headers['link'])).toContain('rel="successor-version"');
  });
});
