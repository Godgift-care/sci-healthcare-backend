import { createHash } from 'node:crypto';

import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { clearLedgerMemos } from '../lib/cache.js';

const OPERATOR_KEY = 'operator-key-for-failure-route-tests';
const BENEFICIARY = 'b'.repeat(64);

let app: FastifyInstance;
let client = 0;

async function get(url: string, key?: string) {
  client += 1;
  return app.inject({
    method: 'GET',
    url,
    headers: {
      'x-forwarded-for': `10.41.7.${client}`,
      ...(key ? { 'x-api-key': key } : {}),
    },
  });
}

beforeAll(async () => {
  env.OPERATOR_API_KEY_HASHES = `ops:${createHash('sha256').update(OPERATOR_KEY).digest('hex')}`;
  app = await buildApp({ logger: false });
  await prisma.failedEvent.deleteMany();
  const seen = new Date('2026-10-01T00:00:00Z');
  for (const id of ['417-a', '417-b', '417-c']) {
    await prisma.failedEvent.create({
      data: {
        id,
        name: 'voucher_created',
        ledger: 10,
        raw: JSON.stringify({ id, contractId: 'C1', txHash: 'abc', topic: [], value: '' }),
        error: `bad row for ${BENEFICIARY}`,
        firstSeen: seen,
        // Equal on purpose: paging has to fall back on the id.
        lastSeen: seen,
      },
    });
  }
});

afterAll(async () => {
  env.OPERATOR_API_KEY_HASHES = '';
  await prisma.failedEvent.deleteMany();
  await app.close();
});

describe('GET /v1/failures (#417)', () => {
  it('refuses anonymous callers and integrator keys', async () => {
    for (const key of [undefined, 'test-api-key-for-rate-limit-tests', 'wrong']) {
      expect((await get('/v1/failures', key)).statusCode).toBe(401);
      expect((await get('/v1/failures/417-a', key)).statusCode).toBe(401);
    }
  });

  it('pages every unresolved failure once, without patient references', async () => {
    const seen: string[] = [];
    let url = '/v1/failures?limit=2';
    for (;;) {
      const res = await get(url, OPERATOR_KEY);
      expect(res.statusCode).toBe(200);
      expect(res.headers['cache-control']).toBe('no-store');
      expect(res.body).not.toContain(BENEFICIARY);
      const body = res.json();
      seen.push(...body.failures.map((f: { id: string }) => f.id));
      if (!body.nextCursor) break;
      url = `/v1/failures?limit=2&cursor=${body.nextCursor}`;
    }
    expect(seen).toEqual(['417-c', '417-b', '417-a']);
  });

  it('inspects one failure and 404s an unknown one', async () => {
    const res = await get('/v1/failures/417-a', OPERATOR_KEY);
    expect(res.json()).toMatchObject({ id: '417-a', txHash: 'abc', fields: null });
    expect((await get('/v1/failures/nope', OPERATOR_KEY)).statusCode).toBe(404);
  });
});

describe('GET /v1/summary (#419)', () => {
  beforeAll(async () => {
    await prisma.indexerState.upsert({
      where: { id: 1 },
      create: { id: 1, lastLedger: 500 },
      update: { lastLedger: 500 },
    });
    clearLedgerMemos();
  });

  it('matches the endpoints it summarises', async () => {
    const summary = (await get('/v1/summary')).json();
    expect(summary.totals).toEqual((await get('/v1/stats')).json());
    expect(summary.recentActivity).toEqual((await get('/v1/stats/daily?days=7')).json());
    const counted = Object.values<number>(summary.vouchersByStatus).reduce((a, b) => a + b, 0);
    expect(counted).toBe(summary.totals.vouchers);
    expect(summary.ledger).toBe(500);
  });

  it('keeps the aggregates until the ledger moves', async () => {
    const before = (await get('/v1/summary')).json();
    await prisma.provider.create({
      data: {
        address: 'GSUMMARYCLINIC0000000000000000000000000000000000000000000',
        name: 'Summary Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(),
      },
    });
    expect((await get('/v1/summary')).json().totals).toEqual(before.totals);

    await prisma.indexerState.update({ where: { id: 1 }, data: { lastLedger: 501 } });
    const after = (await get('/v1/summary')).json();
    expect(after.totals.providers).toBe(before.totals.providers + 1);
    await prisma.provider.deleteMany({
      where: { address: 'GSUMMARYCLINIC0000000000000000000000000000000000000000000' },
    });
  });
});
