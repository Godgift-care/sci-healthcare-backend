import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { WEBHOOK_SECRETS } from '../env.js';
import {
  sendTestWebhook,
  UnsafeWebhookTestUrlError,
  WEBHOOK_TEST_EVENT,
} from '../lib/webhook-test.js';
import {
  webhookSignatureHeader,
  WEBHOOK_ATTEMPT_HEADER,
  WEBHOOK_DELIVERY_ID_HEADER,
  WEBHOOK_SIGNATURE_HEADER,
} from '../lib/webhooks.js';

const SECRET = 'test-delivery-secret-0123456789';

beforeEach(async () => {
  await prisma.webhookSubscription.deleteMany();
});

afterAll(async () => {
  await prisma.webhookSubscription.deleteMany();
  await prisma.$disconnect();
});

describe('sendTestWebhook', () => {
  it('sends a signed ping with delivery headers and reports latency', async () => {
    const now = new Date('2026-12-22T12:00:00.000Z');
    const fetchImpl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      expect(input).toBe('https://clinic.example/hook');
      expect(init?.method).toBe('POST');
      expect(init?.redirect).toBe('manual');
      const headers = init?.headers as Record<string, string>;
      expect(headers['content-type']).toBe('application/json');
      expect(headers[WEBHOOK_DELIVERY_ID_HEADER]).toMatch(/^[0-9a-f-]{36}$/);
      expect(headers[WEBHOOK_ATTEMPT_HEADER]).toBe('1');
      expect(headers[WEBHOOK_SIGNATURE_HEADER]).toBe(
        webhookSignatureHeader(String(init?.body), [SECRET]),
      );
      expect(JSON.parse(String(init?.body))).toEqual({
        event: WEBHOOK_TEST_EVENT,
        sentAt: now.toISOString(),
      });
      return new Response('ok', { status: 200 });
    });

    const result = await sendTestWebhook({
      url: 'https://clinic.example/hook',
      secret: SECRET,
      fetchImpl: fetchImpl as unknown as typeof fetch,
      now: () => now,
      allowPrivate: true,
    });

    expect(result).toMatchObject({
      ok: true,
      delivered: true,
      status: 200,
      event: WEBHOOK_TEST_EVENT,
      url: 'https://clinic.example/hook',
      error: null,
    });
    expect(result.latencyMs).toBeGreaterThanOrEqual(0);
    expect(result.deliveryId).toMatch(/^[0-9a-f-]{36}$/);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('uses a custom event and the stored subscription secret when no secret is passed', async () => {
    await prisma.webhookSubscription.create({
      data: {
        id: 'stored-secret-sub',
        url: 'https://stored.example/hook',
        secret: SECRET,
      },
    });
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers[WEBHOOK_SIGNATURE_HEADER]).toBe(
        webhookSignatureHeader(String(init?.body), [SECRET]),
      );
      return new Response(null, { status: 204 });
    });

    const result = await sendTestWebhook({
      url: 'https://stored.example/hook',
      event: 'provider.registered',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      allowPrivate: true,
    });

    expect(result).toMatchObject({ ok: true, status: 204, event: 'provider.registered' });
  });

  it('falls back to WEBHOOK_SECRETS when the URL has no stored subscription secret', async () => {
    const fetchImpl = vi.fn(async (_input: string | URL | Request, init?: RequestInit) => {
      const headers = init?.headers as Record<string, string>;
      expect(headers[WEBHOOK_SIGNATURE_HEADER]).toBe(
        webhookSignatureHeader(String(init?.body), WEBHOOK_SECRETS),
      );
      return new Response(null, { status: 200 });
    });

    const result = await sendTestWebhook({
      url: 'https://unconfigured.example/hook',
      fetchImpl: fetchImpl as unknown as typeof fetch,
      allowPrivate: true,
    });
    expect(result.ok).toBe(true);
  });

  it('reports HTTP failures and network errors without throwing', async () => {
    const failed = await sendTestWebhook({
      url: 'https://clinic.example/hook',
      secret: SECRET,
      allowPrivate: true,
      fetchImpl: vi.fn(async () => new Response('bad', { status: 503 })) as unknown as typeof fetch,
    });
    expect(failed).toMatchObject({
      ok: false,
      delivered: false,
      status: 503,
      error: 'HTTP 503',
    });

    const offline = await sendTestWebhook({
      url: 'https://clinic.example/hook',
      secret: SECRET,
      allowPrivate: true,
      fetchImpl: vi.fn(async () => {
        throw new Error('connection refused');
      }) as unknown as typeof fetch,
    });
    expect(offline).toMatchObject({
      ok: false,
      delivered: false,
      status: null,
      error: 'connection refused',
    });

    const aborted = await sendTestWebhook({
      url: 'https://clinic.example/hook',
      secret: SECRET,
      allowPrivate: true,
      fetchImpl: vi.fn(async () => {
        throw Object.assign(new Error('aborted'), { name: 'AbortError' });
      }) as unknown as typeof fetch,
    });
    expect(aborted.error).toContain('timed out after');
  });

  it('ignores a failed response body drain', async () => {
    const response = {
      ok: true,
      status: 200,
      arrayBuffer: vi.fn(async () => {
        throw new Error('body already closed');
      }),
    } as unknown as Response;
    const result = await sendTestWebhook({
      url: 'https://clinic.example/hook',
      secret: SECRET,
      allowPrivate: true,
      fetchImpl: vi.fn(async () => response) as unknown as typeof fetch,
    });
    expect(result.ok).toBe(true);
  });

  it('refuses invalid, non-http and private destinations before fetching', async () => {
    const fetchImpl = vi.fn();
    const common = {
      fetchImpl: fetchImpl as unknown as typeof fetch,
      allowPrivate: false,
    };

    await expect(sendTestWebhook({ ...common, url: 'not-a-url' })).rejects.toBeInstanceOf(
      UnsafeWebhookTestUrlError,
    );
    await expect(
      sendTestWebhook({ ...common, url: 'ftp://clinic.example/hook' }),
    ).rejects.toBeInstanceOf(UnsafeWebhookTestUrlError);
    await expect(
      sendTestWebhook({ ...common, url: 'http://127.0.0.1:9/hook' }),
    ).rejects.toBeInstanceOf(UnsafeWebhookTestUrlError);

    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('rethrows non-destination failures from resolution', async () => {
    await expect(
      sendTestWebhook({
        url: 'http://nonexistent-host-for-webhook-test.invalid/hook',
        allowPrivate: false,
        fetchImpl: vi.fn() as unknown as typeof fetch,
      }),
    ).rejects.toThrow(/could not resolve/);
  });
});
