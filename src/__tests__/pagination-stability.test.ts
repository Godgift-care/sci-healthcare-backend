/**
 * Cursor pagination while rows are being written (#424): every row present
 * when a walk starts is returned exactly once.
 */
import { Keypair } from '@stellar/stellar-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';

const CLINIC = Keypair.random().publicKey();
const FUNDER = Keypair.random().publicKey();
const WHEN = new Date('2026-10-01T00:00:00Z');

let app: FastifyInstance;
let client = 0;
let nextId = 0;

async function get(url: string) {
  client += 1;
  return app.inject({
    method: 'GET',
    url,
    headers: { 'x-forwarded-for': `10.42.${client >> 8}.${client & 255}` },
  });
}

/** Ties on every sort key, so only the tie-break separates neighbours. */
async function insert(): Promise<string> {
  nextId += 1;
  const id = String(424_000 + nextId);
  await prisma.voucher.create({
    data: {
      id,
      seq: BigInt(id),
      funder: FUNDER,
      beneficiaryRef: 'c'.repeat(64),
      providerAddress: CLINIC,
      serviceCode: 1,
      amount: nextId % 2 ? '100' : '200',
      status: 'Funded',
      createdAt: WHEN,
      expiresAt: WHEN,
    },
  });
  return id;
}

async function clean() {
  await prisma.voucher.deleteMany({ where: { providerAddress: CLINIC } });
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await prisma.provider.create({
    data: {
      address: CLINIC,
      name: 'Pagination Clinic',
      country: 'NG',
      status: 'Active',
      registeredAt: WHEN,
    },
  });
});

beforeEach(clean);

afterAll(async () => {
  await clean();
  await prisma.provider.deleteMany({ where: { address: CLINIC } });
  await app.close();
});

describe('voucher pagination under concurrent writes (#424)', () => {
  it.each(
    ['createdAt', 'expiresAt', 'amount'].flatMap((sort) => [
      [sort, 'asc'],
      [sort, 'desc'],
    ]),
  )('returns each row once, sorted by %s %s', async (sort, order) => {
    const original: string[] = [];
    for (let i = 0; i < 9; i += 1) original.push(await insert());

    const base = `/v1/vouchers?funder=${FUNDER}&sort=${sort}&order=${order}&limit=2`;
    const seen: string[] = [];
    let cursor: string | undefined;
    for (let pages = 0; pages < 30; pages += 1) {
      const res = await get(cursor ? `${base}&cursor=${cursor}` : base);
      expect(res.statusCode).toBe(200);
      const body = res.json();
      seen.push(...body.vouchers.map((v: { id: string }) => v.id));
      cursor = body.nextCursor ?? undefined;
      if (!cursor) break;
      if (pages < 4) await insert();
    }

    expect(new Set(seen).size).toBe(seen.length);
    expect(seen).toEqual(expect.arrayContaining(original));
  });

  it('refuses a cursor issued for another ordering', async () => {
    for (let i = 0; i < 3; i += 1) await insert();
    const base = `/v1/vouchers?funder=${FUNDER}&limit=1`;
    const byAmount = (await get(`${base}&sort=amount`)).json().nextCursor;
    const byDefault = (await get(base)).json().nextCursor;

    for (const url of [
      `${base}&cursor=${byAmount}`,
      `${base}&sort=expiresAt&cursor=${byAmount}`,
      `${base}&sort=amount&cursor=${byDefault}`,
    ]) {
      const res = await get(url);
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('invalid_cursor');
    }
  });
});
