import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

/**
 * #411 — an integrator reads only its own webhook deliveries.
 *
 * The environment is set before the app is imported because `src/env.ts` is
 * evaluated once. Two integrators are configured, each owning one endpoint,
 * so a row for one tenant must never appear in the other's page.
 */
const keyA = 'integrator-a-secret-key';
const keyB = 'integrator-b-secret-key';
const hash = (value: string) => createHash('sha256').update(value).digest('hex');
const endpointA = 'https://clinic-a.example/hooks?token=hidden';
const endpointB = 'https://clinic-b.example/hooks';

const keyC = 'integrator-c-secret-key';
process.env.API_KEY_HASHES = `clinic-a:${hash(keyA)},clinic-b:${hash(keyB)},clinic-c:${hash(keyC)}`;
process.env.WEBHOOK_ENDPOINTS = JSON.stringify([
  { url: endpointA, integrator: 'clinic-a' },
  { url: endpointB, tenant: 'clinic-b' },
]);
process.env.WEBHOOK_SECRET = 'test-webhook-secret-0123456789';

const { buildApp } = await import('../app.js');
const { prisma } = await import('../db.js');

let app: FastifyInstance;

function row(id: string, url: string, overrides: object = {}) {
  return {
    id,
    url,
    event: 'voucher_settled',
    voucherId: '42',
    status: 'Settled',
    ledger: 100,
    payload: '{}',
    nextAttemptAt: new Date(),
    ...overrides,
  };
}

async function get(url: string, key?: string) {
  const res = await app.inject({
    method: 'GET',
    url,
    headers: {
      'x-forwarded-for': `10.0.0.${Math.floor(Math.random() * 250) + 1}`,
      ...(key === undefined ? {} : { 'x-api-key': key }),
    },
  });
  return { status: res.statusCode, body: res.json(), headers: res.headers };
}

beforeEach(async () => {
  if (!app) {
    app = await buildApp({ logger: false });
    await app.ready();
  }
  await prisma.webhookDelivery.deleteMany();
  await prisma.webhookDelivery.createMany({
    data: [
      row('a-delivered', endpointA, {
        attempts: 1,
        deliveredAt: new Date('2026-12-01T10:00:01Z'),
      }),
      row('a-pending', endpointA, { attempts: 2, lastError: 'HTTP 500' }),
      row('b-delivered', endpointB, {
        attempts: 1,
        deliveredAt: new Date('2026-12-01T10:00:02Z'),
      }),
    ],
  });
});

afterAll(async () => {
  if (app) await app.close();
  await prisma.$disconnect();
});

describe('webhook delivery history (#411)', () => {
  it('requires a configured API key', async () => {
    const missing = await get('/v1/webhooks/deliveries');
    expect(missing.status).toBe(401);
    expect(missing.body.error).toBe('unauthorized');

    const wrong = await get('/v1/webhooks/deliveries', 'not-a-key');
    expect(wrong.status).toBe(401);
  });

  it('returns only the calling integrator’s deliveries with status, attempts and timestamps', async () => {
    const res = await get('/v1/webhooks/deliveries', keyA);
    expect(res.status).toBe(200);
    expect(res.body.deliveries.map((d: { id: string }) => d.id).sort()).toEqual([
      'a-delivered',
      'a-pending',
    ]);
    const delivered = res.body.deliveries.find((d: { id: string }) => d.id === 'a-delivered');
    expect(delivered).toMatchObject({
      endpoint: 'https://clinic-a.example/hooks',
      status: 'delivered',
      eventStatus: 'Settled',
      attempts: 1,
    });
    expect(typeof delivered.createdAt).toBe('string');
    expect(typeof delivered.deliveredAt).toBe('string');
    expect(JSON.stringify(res.body)).not.toContain('clinic-b');
    expect(JSON.stringify(res.body)).not.toContain('hidden');
  });

  it('paginates with a keyset cursor and Link header', async () => {
    const first = await get('/v1/webhooks/deliveries?limit=1', keyA);
    expect(first.body.deliveries).toHaveLength(1);
    expect(first.body.nextCursor).toBeTruthy();
    expect(first.headers.link).toContain('rel="next"');

    const second = await get(
      `/v1/webhooks/deliveries?limit=1&cursor=${encodeURIComponent(first.body.nextCursor)}`,
      keyA,
    );
    expect(second.body.deliveries).toHaveLength(1);
    expect(second.body.deliveries[0].id).not.toBe(first.body.deliveries[0].id);
    expect(second.body.nextCursor).toBeNull();
  });

  it('rejects a malformed cursor or limit', async () => {
    expect((await get('/v1/webhooks/deliveries?cursor=bad', keyA)).status).toBe(400);
    expect((await get('/v1/webhooks/deliveries?limit=0', keyA)).status).toBe(400);
    expect((await get('/v1/webhooks/deliveries?limit=101', keyA)).status).toBe(400);
  });

  it('returns an empty page for a valid key that owns no endpoint', async () => {
    const res = await get('/v1/webhooks/deliveries', keyC);
    expect(res.status).toBe(200);
    expect(res.body.deliveries).toEqual([]);
    expect(res.body.nextCursor).toBeNull();
  });
});
