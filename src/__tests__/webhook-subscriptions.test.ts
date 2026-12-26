import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { WEBHOOK_SECRETS } from '../env.js';
import {
  activeSubscriptionEndpoints,
  parseSubscriptionEvents,
  serialiseSubscription,
  subscriptionEndpoint,
  type WebhookSubscriptionRow,
} from '../lib/webhook-subscriptions.js';
import { webhookSignatureHeader, WEBHOOK_SIGNATURE_HEADER } from '../lib/webhooks.js';
import type { FastifyInstance } from 'fastify';

let app: FastifyInstance;

const SECRET = 'subscription-secret-0123456789';

function row(overrides: Partial<WebhookSubscriptionRow> = {}): WebhookSubscriptionRow {
  const now = new Date('2026-12-22T10:00:00.000Z');
  return {
    id: 'sub-1',
    url: 'https://clinic.example/hook',
    secret: SECRET,
    events: null,
    provider: null,
    active: true,
    createdAt: now,
    updatedAt: now,
    ...overrides,
  };
}

async function createSubscription(overrides: Record<string, unknown> = {}) {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/webhooks/subscriptions',
    payload: {
      url: `https://clinic.example/${Math.random().toString(36).slice(2)}`,
      ...overrides,
    },
  });
  expect(res.statusCode).toBe(201);
  return res.json() as {
    id: string;
    url: string;
    events: string[] | null;
    provider: string | null;
    active: boolean;
    hasSecret: boolean;
  };
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
}, 30_000);

afterAll(async () => {
  await prisma.webhookSubscription.deleteMany();
  await app.close();
  await prisma.$disconnect();
});

beforeEach(async () => {
  await prisma.webhookSubscription.deleteMany();
});

describe('webhook-subscriptions helpers', () => {
  it('parses stored event arrays and falls back to null for invalid values', () => {
    expect(parseSubscriptionEvents(null)).toBeNull();
    expect(parseSubscriptionEvents('   ')).toBeNull();
    expect(parseSubscriptionEvents('not json')).toBeNull();
    expect(parseSubscriptionEvents('{}')).toBeNull();
    expect(parseSubscriptionEvents('[]')).toBeNull();
    expect(parseSubscriptionEvents('["voucher_settled", 1]')).toEqual(['voucher_settled']);
    expect(parseSubscriptionEvents('["provider.registered"]')).toEqual(['provider.registered']);
  });

  it('serialises a subscription without exposing its secret', () => {
    expect(
      serialiseSubscription(row({ events: '["voucher_settled"]', provider: 'GCLINIC' })),
    ).toEqual({
      id: 'sub-1',
      url: 'https://clinic.example/hook',
      events: ['voucher_settled'],
      provider: 'GCLINIC',
      active: true,
      hasSecret: true,
      createdAt: '2026-12-22T10:00:00.000Z',
      updatedAt: '2026-12-22T10:00:00.000Z',
    });
    expect(serialiseSubscription(row({ secret: null })).hasSecret).toBe(false);
  });

  it('builds an outbox endpoint using its own secret or deployment secrets', () => {
    expect(subscriptionEndpoint(row({ events: '["voucher_settled"]' }))).toEqual({
      url: 'https://clinic.example/hook',
      secrets: [SECRET],
      events: ['voucher_settled'],
      provider: null,
    });
    expect(subscriptionEndpoint(row({ secret: null, provider: 'GCLINIC' }))).toEqual({
      url: 'https://clinic.example/hook',
      secrets: WEBHOOK_SECRETS,
      events: null,
      provider: 'GCLINIC',
    });
  });

  it('returns only active subscriptions as delivery endpoints', async () => {
    await prisma.webhookSubscription.createMany({
      data: [
        {
          id: 'active-1',
          url: 'https://active.example/hook',
          secret: SECRET,
          events: '["voucher_settled"]',
          active: true,
        },
        {
          id: 'inactive-1',
          url: 'https://inactive.example/hook',
          secret: null,
          active: false,
        },
      ],
    });

    const endpoints = await activeSubscriptionEndpoints();
    expect(endpoints).toHaveLength(1);
    expect(endpoints[0]).toEqual({
      url: 'https://active.example/hook',
      secrets: [SECRET],
      events: ['voucher_settled'],
      provider: null,
    });
  });
});

describe('webhook subscription CRUD routes', () => {
  it('creates, lists, reads, updates and deletes subscriptions', async () => {
    const created = await createSubscription({
      secret: SECRET,
      events: ['voucher_settled'],
      provider: 'GCLINIC',
    });
    expect(created).toMatchObject({
      events: ['voucher_settled'],
      provider: 'GCLINIC',
      active: true,
      hasSecret: true,
    });
    expect(JSON.stringify(created)).not.toContain(SECRET);

    const list = await app.inject({ method: 'GET', url: '/v1/webhooks/subscriptions' });
    expect(list.statusCode).toBe(200);
    expect(list.json()).toMatchObject({ total: 1, limit: 50, offset: 0 });
    expect(list.json().subscriptions).toHaveLength(1);

    const fetched = await app.inject({
      method: 'GET',
      url: `/v1/webhooks/subscriptions/${created.id}`,
    });
    expect(fetched.statusCode).toBe(200);
    expect(fetched.json().id).toBe(created.id);

    const patched = await app.inject({
      method: 'PATCH',
      url: `/v1/webhooks/subscriptions/${created.id}`,
      payload: {
        active: false,
        events: null,
        provider: null,
        secret: null,
        url: 'https://updated.example/hook',
      },
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toMatchObject({
      url: 'https://updated.example/hook',
      active: false,
      events: null,
      provider: null,
      hasSecret: false,
    });

    const deleted = await app.inject({
      method: 'DELETE',
      url: `/v1/webhooks/subscriptions/${created.id}`,
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json()).toMatchObject({ id: created.id, deleted: true });

    const missing = await app.inject({
      method: 'GET',
      url: `/v1/webhooks/subscriptions/${created.id}`,
    });
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toBe('webhook_subscription_not_found');
  });

  it('accepts an omitted secret, empty events and an empty patch', async () => {
    const created = await createSubscription({ events: [], active: false });
    expect(created).toMatchObject({ hasSecret: false, events: null, active: false });

    const patched = await app.inject({
      method: 'PATCH',
      url: `/v1/webhooks/subscriptions/${created.id}`,
      payload: {},
    });
    expect(patched.statusCode).toBe(200);
    expect(patched.json().id).toBe(created.id);
  });

  it('filters, paginates and validates list queries', async () => {
    await createSubscription({ url: 'https://one.example/hook', active: true });
    await createSubscription({ url: 'https://two.example/hook', active: false });
    await createSubscription({ url: 'https://three.example/hook', active: true });

    const active = await app.inject({
      method: 'GET',
      url: '/v1/webhooks/subscriptions?active=true',
    });
    expect(active.json().total).toBe(2);

    const inactive = await app.inject({
      method: 'GET',
      url: '/v1/webhooks/subscriptions?active=false',
    });
    expect(inactive.json().total).toBe(1);

    const page = await app.inject({
      method: 'GET',
      url: '/v1/webhooks/subscriptions?limit=1&offset=1',
    });
    expect(page.json()).toMatchObject({ total: 3, limit: 1, offset: 1 });
    expect(page.json().subscriptions).toHaveLength(1);

    const invalid = await app.inject({
      method: 'GET',
      url: '/v1/webhooks/subscriptions?limit=0',
    });
    expect(invalid.statusCode).toBe(400);
    expect(invalid.json().error).toBe('invalid_query');
  });

  it('rejects duplicate URLs and invalid bodies', async () => {
    const first = await createSubscription({ url: 'https://duplicate.example/hook' });
    const duplicate = await app.inject({
      method: 'POST',
      url: '/v1/webhooks/subscriptions',
      payload: { url: 'https://duplicate.example/hook' },
    });
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json().error).toBe('webhook_subscription_exists');

    for (const payload of [
      {},
      { url: 'not-a-url' },
      { url: 'ftp://example.com/hook' },
      { url: 'https://ok.example/hook', secret: 'short' },
      { url: 'https://ok.example/hook', events: [''] },
      { url: 'https://ok.example/hook', unexpected: true },
    ]) {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/subscriptions',
        payload,
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('bad_request');
    }

    const second = await createSubscription({ url: 'https://second.example/hook' });
    const duplicatePatch = await app.inject({
      method: 'PATCH',
      url: `/v1/webhooks/subscriptions/${second.id}`,
      payload: { url: first.url },
    });
    expect(duplicatePatch.statusCode).toBe(409);

    const invalidPatch = await app.inject({
      method: 'PATCH',
      url: `/v1/webhooks/subscriptions/${second.id}`,
      payload: { url: 'ftp://example.com/hook' },
    });
    expect(invalidPatch.statusCode).toBe(400);

    const missingPatch = await app.inject({
      method: 'PATCH',
      url: '/v1/webhooks/subscriptions/missing-id',
      payload: { active: true },
    });
    expect(missingPatch.statusCode).toBe(404);

    const missingDelete = await app.inject({
      method: 'DELETE',
      url: '/v1/webhooks/subscriptions/missing-id',
    });
    expect(missingDelete.statusCode).toBe(404);
  });

  it('rejects invalid ids and supports the PUT and unversioned aliases', async () => {
    const created = await createSubscription({ url: 'https://alias.example/hook' });

    const put = await app.inject({
      method: 'PUT',
      url: `/v1/webhooks/subscriptions/${created.id}`,
      payload: { active: false },
    });
    expect(put.statusCode).toBe(200);
    expect(put.json().active).toBe(false);

    const legacy = await app.inject({
      method: 'GET',
      url: `/webhooks/subscriptions/${created.id}`,
    });
    expect(legacy.statusCode).toBe(200);
    expect(legacy.headers.deprecation).toBe('true');

    const aliasList = await app.inject({ method: 'GET', url: '/webhooks' });
    expect(aliasList.statusCode).toBe(200);
    expect(aliasList.json().total).toBe(1);

    const aliasPost = await app.inject({
      method: 'POST',
      url: '/webhooks',
      payload: { url: 'https://hidden-alias.example/hook' },
    });
    expect(aliasPost.statusCode).toBe(201);

    const aliasDelete = await app.inject({
      method: 'DELETE',
      url: `/webhooks/${created.id}`,
    });
    expect(aliasDelete.statusCode).toBe(200);
  });

  it('signs test deliveries with an explicit or stored secret and reports failures', async () => {
    const created = await createSubscription({
      url: 'https://test.example/hook',
      secret: SECRET,
    });
    const fetchMock = vi
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response('ok', { status: 200 }))
      .mockResolvedValueOnce(new Response('nope', { status: 500 }))
      .mockRejectedValueOnce(new Error('offline'))
      .mockRejectedValueOnce(Object.assign(new Error('timeout'), { name: 'TimeoutError' }));
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/test',
        payload: { url: created.url, secret: SECRET, event: 'voucher_settled' },
      });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({
        ok: true,
        delivered: true,
        status: 200,
        event: 'voucher_settled',
        url: created.url,
        error: null,
      });
      const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
      expect(url).toBe(created.url);
      const body = String(init.body);
      expect(JSON.parse(body)).toMatchObject({ event: 'voucher_settled' });
      expect((init.headers as Record<string, string>)[WEBHOOK_SIGNATURE_HEADER]).toBe(
        webhookSignatureHeader(body, [SECRET]),
      );

      const stored = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/test',
        payload: { url: created.url },
      });
      expect(stored.statusCode).toBe(200);
      expect(stored.json()).toMatchObject({ ok: true, event: 'ping' });
      const storedInit = fetchMock.mock.calls[1]?.[1] as RequestInit;
      expect((storedInit.headers as Record<string, string>)[WEBHOOK_SIGNATURE_HEADER]).toBe(
        webhookSignatureHeader(String(storedInit.body), [SECRET]),
      );

      const failed = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/test',
        payload: { url: 'https://other.example/hook', secret: SECRET },
      });
      expect(failed.statusCode).toBe(200);
      expect(failed.json()).toMatchObject({ ok: false, status: 500, error: 'HTTP 500' });

      const offline = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/test',
        payload: { url: 'https://offline.example/hook', secret: SECRET },
      });
      expect(offline.json()).toMatchObject({ ok: false, status: null, error: 'offline' });

      const timedOut = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/test',
        payload: { url: 'https://timeout.example/hook', secret: SECRET },
      });
      expect(timedOut.json().error).toContain('timed out after');
    } finally {
      fetchMock.mockRestore();
    }

    for (const payload of [
      {},
      { url: 'ftp://example.com/hook' },
      { url: 'https://ok.example/hook', extra: 1 },
    ]) {
      const res = await app.inject({ method: 'POST', url: '/v1/webhooks/test', payload });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('bad_request');
    }
  });
});
