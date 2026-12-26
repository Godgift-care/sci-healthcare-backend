import { Keypair } from '@stellar/stellar-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';

/**
 * `GET /vouchers?ids=` (#235): look up a known set of vouchers in one request.
 *
 * Found rows come back in ascending id order, unknown ids are ignored, the
 * response has the normal list shape, and more than 50 ids is a 400. Rows are
 * scoped to a reserved id prefix so other suites cannot affect the result.
 */

const FUNDER = Keypair.random().publicKey();
const CLINIC = Keypair.random().publicKey();
const REF = 'c'.repeat(64);
const PREFIX = 'vbatch-';
const IDS = [`${PREFIX}1`, `${PREFIX}2`, `${PREFIX}3`];
const BASE = Date.UTC(2026, 5, 1, 12, 0, 0);

let app: FastifyInstance;

async function get(url: string) {
  const res = await app.inject({ method: 'GET', url });
  return { status: res.statusCode, body: res.json(), headers: res.headers };
}

async function clear(): Promise<void> {
  await prisma.voucher.deleteMany({ where: { id: { startsWith: PREFIX } } });
  await prisma.provider.deleteMany({ where: { address: CLINIC } });
}

async function seed(): Promise<void> {
  await prisma.provider.create({
    data: {
      address: CLINIC,
      name: 'Batch Lookup Clinic',
      country: 'KE',
      status: 'Active',
      registeredAt: new Date(BASE),
      updatedAt: new Date(BASE),
    },
  });
  await prisma.voucher.createMany({
    data: IDS.map((id, i) => ({
      id,
      funder: FUNDER,
      beneficiaryRef: REF,
      providerAddress: CLINIC,
      serviceCode: 1,
      amount: '1000',
      status: 'Funded',
      createdAt: new Date(BASE + i * 60_000),
      expiresAt: new Date(BASE + (i + 30) * 60_000),
      updatedAt: new Date(BASE + i * 60_000),
    })),
  });
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await clear();
  await app.close();
});

beforeEach(async () => {
  await clear();
  await seed();
});

describe('GET /vouchers?ids= (#235)', () => {
  it('returns the found vouchers in ascending id order with the list shape', async () => {
    const { status, body } = await get(`/vouchers?ids=${IDS[2]},${IDS[0]},${IDS[1]}`);
    expect(status).toBe(200);
    expect(body.vouchers.map((v: { id: string }) => v.id)).toEqual(IDS);
    expect(body).toMatchObject({ limit: 50, offset: 0 });
    expect(body.vouchers[0]).toMatchObject({
      id: IDS[0],
      funder: FUNDER,
      provider: { address: CLINIC, name: 'Batch Lookup Clinic', country: 'KE' },
      status: 'Funded',
      amount: '1000',
    });
  });

  it('ignores unknown ids and duplicates', async () => {
    const { status, body } = await get(`/vouchers?ids=${IDS[1]},missing,${PREFIX}999,${IDS[1]}`);
    expect(status).toBe(200);
    expect(body.vouchers.map((v: { id: string }) => v.id)).toEqual([IDS[1]]);
  });

  it('answers an empty list when none of the ids exist', async () => {
    const { status, body } = await get(`/vouchers?ids=missing-1,missing-2`);
    expect(status).toBe(200);
    expect(body.vouchers).toEqual([]);
  });

  it('rejects more than 50 ids with 400', async () => {
    const tooMany = Array.from({ length: 51 }, (_, i) => `id-${i}`).join(',');
    const { status, body } = await get(`/vouchers?ids=${tooMany}`);
    expect(status).toBe(400);
    expect(body.error).toBe('invalid_query');
  });

  it('rejects an empty ids value with 400', async () => {
    const { status, body } = await get('/vouchers?ids=');
    expect(status).toBe(400);
    expect(body.error).toBe('invalid_query');
  });
});
