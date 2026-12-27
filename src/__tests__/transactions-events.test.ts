import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';

/** `GET /transactions/{hash}/events`: the append-only log for one tx. */

const HASH = 'a'.repeat(64);

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

beforeEach(async () => {
  await prisma.contractEvent.deleteMany();
});

afterAll(async () => {
  await prisma.contractEvent.deleteMany();
  await app.close();
  await prisma.$disconnect();
});

describe('GET /transactions/{hash}/events', () => {
  it('rejects a hash that is not 64 hexadecimal characters', async () => {
    const res = await app.inject({ method: 'GET', url: '/transactions/not-a-hash/events' });
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: 'bad_request' });
  });

  it('returns events in ledger order and reads their stored JSON', async () => {
    await prisma.contractEvent.createMany({
      data: [
        {
          id: 'evt-2',
          contractId: 'C1',
          contract: 'voucher',
          name: 'voucher_settled',
          ledger: 2,
          txHash: HASH,
          closedAt: new Date('2026-01-01T00:00:00Z'),
          data: JSON.stringify({ voucher_id: '1' }),
        },
        {
          id: 'evt-1',
          contractId: 'C1',
          contract: 'voucher',
          name: 'voucher_created',
          ledger: 1,
          txHash: HASH,
          closedAt: new Date('2026-01-01T00:00:00Z'),
          // A row edited or corrupted after indexing must not break the route.
          data: 'not json',
        },
      ],
    });

    const res = await app.inject({ method: 'GET', url: `/transactions/${HASH}/events` });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ txHash: HASH, total: 2 });
    expect(res.json().events).toEqual([
      expect.objectContaining({ id: 'evt-1', data: null }),
      expect.objectContaining({ id: 'evt-2', data: { voucher_id: '1' } }),
    ]);
  });
});
