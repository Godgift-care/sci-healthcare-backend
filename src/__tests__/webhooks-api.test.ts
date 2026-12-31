import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import type { WebhookEndpoint } from '../env.js';
import {
  endpointWantsEvent,
  listFailedWebhookDeliveries,
  retryFailedWebhookDelivery,
  webhookDeliveryStats,
  webhookSubscriptions,
  type WebhookEvent,
} from '../lib/webhooks.js';

const CLINIC = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
const OTHER_CLINIC = 'GDRHSGBLCHN4DNXQMIHWR3XJH4JM4ZNEIZGURNG42KSQVYULDW3PQH3I';
const SECRET = 'api-test-webhook-secret';

function endpoint(url: string, extra: Partial<WebhookEndpoint> = {}): WebhookEndpoint {
  return {
    url,
    secrets: [SECRET],
    events: null,
    provider: null,
    ...extra,
  };
}

async function addDelivery(
  id: string,
  data: {
    url: string;
    deliveredAt?: Date | null;
    abandonedAt?: Date | null;
    attempts?: number;
    latencyMs?: number | null;
    statusCode?: number | null;
    lastError?: string | null;
    createdAt?: Date;
    event?: string;
  },
): Promise<void> {
  await prisma.webhookDelivery.create({
    data: {
      id,
      url: data.url,
      event: data.event ?? 'voucher_settled',
      voucherId: id,
      status: 'Settled',
      ledger: 1,
      payload: JSON.stringify({ event: data.event ?? 'voucher_settled', voucherId: id }),
      nextAttemptAt: new Date(),
      createdAt: data.createdAt ?? new Date(),
      attempts: data.attempts ?? 1,
      deliveredAt: data.deliveredAt ?? null,
      abandonedAt: data.abandonedAt ?? null,
      latencyMs: data.latencyMs ?? null,
      statusCode: data.statusCode ?? null,
      lastError: data.lastError ?? null,
    },
  });
}

beforeEach(async () => {
  await prisma.webhookDelivery.deleteMany();
});

describe('webhook subscription filters and introspection (#444)', () => {
  it('returns configured filters without leaking secrets or query tokens', () => {
    const subscriptions = webhookSubscriptions([
      endpoint('https://clinic.example/hooks?token=private-token', {
        events: ['voucher_settled'],
        provider: CLINIC,
      }),
      endpoint('https://all.example/hooks'),
    ]);

    expect(subscriptions).toEqual([
      {
        endpoint: 'https://clinic.example/hooks',
        events: ['voucher_settled'],
        provider: CLINIC,
        secretCount: 1,
      },
      {
        endpoint: 'https://all.example/hooks',
        events: null,
        provider: null,
        secretCount: 1,
      },
    ]);
    expect(JSON.stringify(subscriptions)).not.toContain('private-token');
    expect(JSON.stringify(subscriptions)).not.toContain(SECRET);
  });

  it('applies event and provider filters to clinic and service events too', () => {
    const filtered = {
      events: ['provider.status_changed', 'service.price_changed'],
      provider: CLINIC,
    };
    const events: WebhookEvent[] = [
      { event: 'provider.status_changed', provider: CLINIC, status: 'Suspended', ledger: 1 },
      { event: 'provider.status_changed', provider: OTHER_CLINIC, status: 'Suspended', ledger: 2 },
      {
        event: 'service.price_changed',
        provider: CLINIC,
        serviceCode: 7,
        price: '100',
        ledger: 3,
      },
      { event: 'provider.registered', provider: CLINIC, status: 'Active', ledger: 4 },
    ];
    expect(events.map((event) => endpointWantsEvent(filtered, event))).toEqual([
      true,
      false,
      true,
      false,
    ]);
  });
});

describe('webhook delivery analytics (#445)', () => {
  it('computes per-subscription success rate, average latency and failure reasons', () => {
    const now = new Date('2026-12-23T12:00:00Z');
    const since = new Date(now.getTime() - 7 * 24 * 60 * 60 * 1000);
    // The helper reads the database, so this test seeds inside the suite's DB.
    return (async () => {
      const active = endpoint('https://active.example/hooks', {
        events: ['voucher_settled'],
        provider: CLINIC,
      });
      const idle = endpoint('https://idle.example/hooks');
      const old = new Date(since.getTime() - 60_000);
      await addDelivery('stats-ok-1', {
        url: active.url,
        deliveredAt: now,
        latencyMs: 100,
        statusCode: 200,
        createdAt: now,
      });
      await addDelivery('stats-ok-2', {
        url: active.url,
        deliveredAt: now,
        latencyMs: 300,
        statusCode: 204,
        createdAt: now,
      });
      await addDelivery('stats-fail-1', {
        url: active.url,
        abandonedAt: now,
        attempts: 6,
        latencyMs: 50,
        statusCode: 503,
        lastError: 'HTTP 503',
        createdAt: now,
      });
      await addDelivery('stats-fail-2', {
        url: active.url,
        abandonedAt: now,
        lastError: 'connect ECONNREFUSED https://active.example/hooks?token=secret',
        createdAt: now,
      });
      await addDelivery('stats-pending', {
        url: active.url,
        lastError: 'HTTP 500',
        createdAt: now,
      });
      await addDelivery('stats-old', {
        url: active.url,
        deliveredAt: old,
        createdAt: old,
      });

      const stats = await webhookDeliveryStats({ days: 7, now, endpoints: [active, idle] });

      expect(stats.enabled).toBe(true);
      expect(stats.windowDays).toBe(7);
      expect(stats.since).toBe(since.toISOString());
      expect(stats.subscriptions.map((s) => s.endpoint)).toEqual([
        'https://active.example/hooks',
        'https://idle.example/hooks',
      ]);
      const activeStats = stats.subscriptions[0]!;
      expect(activeStats).toMatchObject({
        events: ['voucher_settled'],
        provider: CLINIC,
        total: 5,
        delivered: 2,
        pending: 1,
        abandoned: 2,
        attempts: 10,
        successRate: 0.5,
        averageLatencyMs: 150,
      });
      expect(activeStats.failureReasons).toEqual(
        expect.arrayContaining([
          { reason: 'HTTP 503', count: 1 },
          { reason: 'connect ECONNREFUSED <url>', count: 1 },
          { reason: 'HTTP 500', count: 1 },
        ]),
      );
      expect(activeStats.failureReasons).toHaveLength(3);
      expect(activeStats.failureReasons.map((f) => f.reason)).not.toContain('secret');
      const idleStats = stats.subscriptions[1]!;
      expect(idleStats).toMatchObject({
        total: 0,
        delivered: 0,
        attempts: 0,
        successRate: null,
        averageLatencyMs: null,
        failureReasons: [],
      });
    })();
  });
});

describe('webhook dead-letter inspection and retry (#446)', () => {
  it('lists abandoned deliveries and requeues a retry exactly once', async () => {
    await addDelivery('dead-1', {
      url: 'https://dead.example/hooks',
      abandonedAt: new Date('2026-12-23T10:00:00Z'),
      attempts: 6,
      lastError: 'HTTP 500',
      statusCode: 500,
      latencyMs: 25,
    });
    await addDelivery('live-1', {
      url: 'https://live.example/hooks',
      deliveredAt: new Date(),
      attempts: 1,
    });

    const listed = await listFailedWebhookDeliveries();
    expect(listed.total).toBe(1);
    expect(listed.deliveries[0]).toMatchObject({
      id: 'dead-1',
      endpoint: 'https://dead.example/hooks',
      attempts: 6,
      lastError: 'HTTP 500',
      statusCode: 500,
      latencyMs: 25,
      payload: { event: 'voucher_settled', voucherId: 'dead-1' },
    });

    const queued = await retryFailedWebhookDelivery('dead-1', new Date('2026-12-23T11:00:00Z'));
    expect(queued).toEqual({
      status: 'queued',
      id: 'dead-1',
      nextAttemptAt: '2026-12-23T11:00:00.000Z',
    });
    const row = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: 'dead-1' } });
    expect(row).toMatchObject({
      abandonedAt: null,
      deliveredAt: null,
      attempts: 0,
      lastError: null,
      latencyMs: null,
      statusCode: null,
    });

    // A double click cannot queue or deliver the same row twice.
    expect(await retryFailedWebhookDelivery('dead-1')).toEqual({ status: 'not_failed' });
    expect(await retryFailedWebhookDelivery('missing')).toEqual({ status: 'not_found' });
  });
});

describe('webhook API routes', () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = await buildApp({ logger: false });
    await app.ready();
  });

  beforeEach(async () => {
    await prisma.webhookDelivery.deleteMany();
  });

  afterAll(async () => {
    await app.close();
    await prisma.$disconnect();
  });

  it('serves subscriptions, stats and dead-letter routes', async () => {
    // Since #488 /webhooks/subscriptions is the database-backed CRUD list
    // (covered in webhook-subscriptions.test.ts); the env-configured
    // endpoints and their filters are reported by the stats route below.
    const subscriptions = await app.inject({ method: 'GET', url: '/webhooks/subscriptions' });
    expect(subscriptions.statusCode).toBe(200);
    expect(subscriptions.json()).toMatchObject({ total: expect.any(Number), subscriptions: [] });

    await addDelivery('api-dead', {
      url: 'https://clinic.example.test/webhooks',
      abandonedAt: new Date('2026-12-23T10:00:00Z'),
      attempts: 6,
      lastError: 'HTTP 500',
      statusCode: 500,
      latencyMs: 40,
      createdAt: new Date('2026-12-23T09:00:00Z'),
    });

    const stats = await app.inject({ method: 'GET', url: '/webhooks/deliveries/stats?days=30' });
    expect(stats.statusCode).toBe(200);
    expect(stats.json()).toMatchObject({
      enabled: true,
      windowDays: 30,
      subscriptions: [
        {
          endpoint: 'https://clinic.example.test/webhooks',
          total: 1,
          abandoned: 1,
          failureReasons: [{ reason: 'HTTP 500', count: 1 }],
        },
      ],
    });

    const badStats = await app.inject({ method: 'GET', url: '/webhooks/deliveries/stats?days=0' });
    expect(badStats.statusCode).toBe(400);
    expect(badStats.json()).toMatchObject({ error: 'invalid_query' });

    const failed = await app.inject({
      method: 'GET',
      url: '/webhooks/deliveries/failed?limit=10',
    });
    expect(failed.statusCode).toBe(200);
    expect(failed.json()).toMatchObject({
      total: 1,
      limit: 10,
      offset: 0,
      deliveries: [{ id: 'api-dead', endpoint: 'https://clinic.example.test/webhooks' }],
    });

    const missing = await app.inject({
      method: 'POST',
      url: '/webhooks/deliveries/no-such-id/retry',
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json()).toMatchObject({ error: 'webhook_delivery_not_found' });

    const retry = await app.inject({
      method: 'POST',
      url: '/webhooks/deliveries/api-dead/retry',
    });
    expect(retry.statusCode).toBe(200);
    expect(retry.json()).toMatchObject({ id: 'api-dead', status: 'queued', attempts: 0 });

    const second = await app.inject({
      method: 'POST',
      url: '/webhooks/deliveries/api-dead/retry',
    });
    expect(second.statusCode).toBe(409);
    expect(second.json()).toMatchObject({ error: 'webhook_delivery_not_failed' });
  });
});
