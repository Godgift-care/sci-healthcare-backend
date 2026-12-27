import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { env, WEBHOOK_URLS } from '../env.js';
import { registry } from '../lib/metrics.js';
import {
  backoffMs,
  endpointWantsEvent,
  retryDelayMs,
  enqueueWebhook,
  signWebhook,
  webhookBacklog,
  webhookSignatureHeader,
  WEBHOOK_ATTEMPT_HEADER,
  WEBHOOK_BASE_BACKOFF_MS,
  WEBHOOK_DELIVERY_ID_HEADER,
  WEBHOOK_DELIVERY_INTERVAL_MS,
  WEBHOOK_MAX_BACKOFF_MS,
  WEBHOOK_SIGNATURE_HEADER,
  WebhookDispatcher,
  webhookCircuit,
  webhookPayload,
  type VoucherWebhookEvent,
} from '../lib/webhooks.js';
import type { DecodedEvent } from '../stellar/events.js';
import { Indexer } from '../stellar/indexer.js';

const CLINIC = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
const FUNDER = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
const REF = '72676a6f4fff92b09ab1c6368672b05112062f683014d07c9518d4141d094745';
const SECRET = 'unit-test-webhook-secret';
const OLD_SECRET = 'unit-test-webhook-secret-old';

function fakeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger;
}

/** Writes an outbox row the way the indexer does: inside a transaction. */
async function queue(event: VoucherWebhookEvent): Promise<void> {
  await prisma.$transaction(async (tx) => enqueueWebhook(tx, event));
}

/** A dispatcher whose loop is never scheduled; tests drive `deliverPending`. */
function dispatcherWith(fetchImpl: typeof fetch, opts: object = {}) {
  return new WebhookDispatcher(fakeLog(), {
    fetchImpl,
    intervalMs: 60_000,
    allowPrivate: true,
    ...opts,
  });
}

beforeEach(async () => {
  // Every case shares one endpoint URL, so failures from a previous case
  // would otherwise open the process-wide breaker under the next one.
  webhookCircuit.reset();
  await prisma.webhookDelivery.deleteMany();
  await prisma.receipt.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('webhook payload and signature', () => {
  it('carries the transaction hash for service and provider events', () => {
    expect(
      webhookPayload({
        event: 'service.price_changed',
        provider: CLINIC,
        serviceCode: 101,
        price: '100',
        txHash: 'a'.repeat(64),
        ledger: 7,
      }),
    ).toMatchObject({ event: 'service.price_changed', txHash: 'a'.repeat(64) });
    expect(
      webhookPayload({
        event: 'provider.status_changed',
        provider: CLINIC,
        status: 'Active',
        txHash: 'b'.repeat(64),
        ledger: 8,
      }),
    ).toMatchObject({ event: 'provider.status_changed', txHash: 'b'.repeat(64) });
  });

  it('omits a missing transaction hash from service and provider events too', () => {
    const service = webhookPayload({
      event: 'service.price_changed',
      provider: CLINIC,
      serviceCode: 101,
      price: '100',
      ledger: 7,
    });
    expect(service).not.toHaveProperty('txHash');
    const provider = webhookPayload({
      event: 'provider.status_changed',
      provider: CLINIC,
      status: 'Active',
      ledger: 8,
    });
    expect(provider).not.toHaveProperty('txHash');
  });

  it('omits a missing transaction hash and never carries a beneficiary reference', () => {
    const payload = webhookPayload({
      event: 'voucher_created',
      voucherId: '1',
      status: 'Funded',
      ledger: 5,
    });
    expect(payload).toEqual({
      event: 'voucher_created',
      voucherId: '1',
      status: 'Funded',
      ledger: 5,
    });
    expect(JSON.stringify(payload)).not.toContain('beneficiary');
  });

  it('backoff doubles per attempt and is capped', () => {
    expect(backoffMs(1)).toBe(WEBHOOK_BASE_BACKOFF_MS);
    expect(backoffMs(2)).toBe(WEBHOOK_BASE_BACKOFF_MS * 2);
    expect(backoffMs(3)).toBe(WEBHOOK_BASE_BACKOFF_MS * 4);
    expect(backoffMs(99)).toBe(WEBHOOK_MAX_BACKOFF_MS);
  });
});

describe('webhook backlog (#130)', () => {
  it('counts pending, stale and abandoned rows and publishes the gauges', async () => {
    const staleAgeMs = env.READY_WEBHOOK_MAX_AGE_MS + 60_000;
    const row = (id: string, extra: object = {}) => ({
      id,
      url: 'https://clinic.example/hooks',
      event: 'voucher_settled',
      voucherId: '1',
      status: 'Settled',
      ledger: 1,
      payload: '{}',
      nextAttemptAt: new Date(),
      ...extra,
    });

    await prisma.webhookDelivery.createMany({
      data: [
        row('pending-fresh'),
        row('pending-stale', { createdAt: new Date(Date.now() - staleAgeMs) }),
        row('abandoned', { attempts: 6, abandonedAt: new Date(), lastError: 'HTTP 500' }),
        row('delivered', { attempts: 1, deliveredAt: new Date() }),
      ],
    });

    const backlog = await webhookBacklog();
    expect(backlog).toMatchObject({ pending: 2, stale: 1, abandoned: 1 });
    expect(backlog.oldestPendingAgeSeconds).toBeGreaterThanOrEqual(
      env.READY_WEBHOOK_MAX_AGE_MS / 1000,
    );

    // The same numbers `/ready` reports, so a Prometheus alert can watch the
    // backlog without scraping the readiness route.
    const metrics = await registry.metrics();
    expect(metrics).toContain('webhook_deliveries_pending 2');
    expect(metrics).toContain('webhook_deliveries_abandoned 1');
  });

  it('reports an empty outbox honestly rather than a zero age', async () => {
    const backlog = await webhookBacklog();
    expect(backlog).toEqual({ pending: 0, stale: 0, abandoned: 0, oldestPendingAgeSeconds: null });
  });
});

describe('WebhookDispatcher delivery', () => {
  it('posts the stored body with a correct HMAC-SHA256 signature', async () => {
    const calls: Array<{ url: string; init: RequestInit }> = [];
    const fetchImpl = vi.fn(async (url: string, init: RequestInit) => {
      calls.push({ url: String(url), init });
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    await queue({
      event: 'voucher_settled',
      voucherId: '42',
      status: 'Settled',
      txHash: 'deadbeef',
      ledger: 99,
    });

    const delivered = await dispatcherWith(fetchImpl, { secret: SECRET }).deliverPending();

    expect(delivered).toBe(1);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe(WEBHOOK_URLS[0]);
    expect(calls[0]!.init.method).toBe('POST');

    const body = calls[0]!.init.body as string;
    const headers = calls[0]!.init.headers as Record<string, string>;
    expect(headers[WEBHOOK_SIGNATURE_HEADER]).toBe(signWebhook(body, SECRET));
    expect(JSON.parse(body)).toEqual({
      event: 'voucher_settled',
      voucherId: '42',
      status: 'Settled',
      txHash: 'deadbeef',
      ledger: 99,
    });

    const row = await prisma.webhookDelivery.findFirstOrThrow();
    expect(row.deliveredAt).not.toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.lastError).toBeNull();
  });

  it('retries a 500 and does not deliver again until the backoff elapses', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('boom', { status: 500 }),
    ) as unknown as typeof fetch;
    await queue({ event: 'voucher_created', voucherId: '7', status: 'Funded', ledger: 10 });

    const dispatcher = dispatcherWith(fetchImpl);
    const before = Date.now();
    expect(await dispatcher.deliverPending()).toBe(0);

    const row = await prisma.webhookDelivery.findFirstOrThrow();
    expect(row.deliveredAt).toBeNull();
    expect(row.abandonedAt).toBeNull();
    expect(row.attempts).toBe(1);
    expect(row.lastError).toBe('HTTP 500');
    expect(row.nextAttemptAt.getTime()).toBeGreaterThanOrEqual(before + WEBHOOK_BASE_BACKOFF_MS);

    // Still inside the backoff: nothing is due, so nothing is sent.
    expect(await dispatcher.deliverPending()).toBe(0);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('gives up immediately on a permanent client error', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('nope', { status: 404 }),
    ) as unknown as typeof fetch;
    await queue({ event: 'voucher_claimed', voucherId: '8', status: 'Claimed', ledger: 11 });

    await dispatcherWith(fetchImpl).deliverPending();

    const row = await prisma.webhookDelivery.findFirstOrThrow();
    expect(row.abandonedAt).not.toBeNull();
    expect(row.lastError).toBe('HTTP 404');
    expect(row.attempts).toBe(1);
  });

  it('abandons after the attempt cap', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('down', { status: 503 }),
    ) as unknown as typeof fetch;
    await queue({ event: 'voucher_refunded', voucherId: '9', status: 'Refunded', ledger: 12 });

    const dispatcher = dispatcherWith(fetchImpl, {
      maxAttempts: 3,
      baseBackoffMs: 0,
      maxBackoffMs: 0,
    });

    await dispatcher.deliverPending();
    await dispatcher.deliverPending();
    await dispatcher.deliverPending();

    const row = await prisma.webhookDelivery.findFirstOrThrow();
    expect(row.attempts).toBe(3);
    expect(row.abandonedAt).not.toBeNull();
    expect(fetchImpl).toHaveBeenCalledTimes(3);
  });

  it('treats a network failure as retryable', async () => {
    const fetchImpl = vi.fn(async () => {
      throw new Error('ECONNREFUSED');
    }) as unknown as typeof fetch;
    await queue({ event: 'voucher_attested', voucherId: '10', status: 'Attested', ledger: 13 });

    await dispatcherWith(fetchImpl).deliverPending();

    const row = await prisma.webhookDelivery.findFirstOrThrow();
    expect(row.abandonedAt).toBeNull();
    expect(row.lastError).toBe('ECONNREFUSED');
    expect(row.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });

  it('does not schedule a delivery loop when no endpoint is configured', () => {
    const dispatcher = new WebhookDispatcher(fakeLog(), { urls: [], secret: SECRET });
    expect(dispatcher.enabled).toBe(false);
    // A no-op start must not leave a timer behind.
    expect(() => dispatcher.start()).not.toThrow();
  });

  it('uses a five second default interval', () => {
    expect(WEBHOOK_DELIVERY_INTERVAL_MS).toBe(5_000);
  });
});

describe('webhook outbox and the indexer transaction', () => {
  function createdEvent(overrides: Partial<DecodedEvent['fields']> = {}): DecodedEvent {
    return {
      name: 'voucher_created',
      fields: {
        voucher_id: 5n,
        provider: CLINIC,
        funder: FUNDER,
        beneficiary_ref: Buffer.from(REF, 'hex'),
        service_code: 101,
        amount: 30_000_000n,
        created_at: 1n,
        expires_at: 2n,
        ...overrides,
      },
      contractId: env.VOUCHER_CONTRACT_ID,
      txHash: 'tx-created',
      ledger: 7,
      ledgerClosedAt: new Date('2026-10-01T00:00:00Z'),
      id: 'evt-created',
    };
  }

  it('queues a delivery in the same transaction as the projection', async () => {
    await new Indexer(fakeLog()).applyEvent(createdEvent());

    const row = await prisma.webhookDelivery.findFirstOrThrow();
    expect(row).toMatchObject({
      url: WEBHOOK_URLS[0],
      event: 'voucher_created',
      voucherId: '5',
      status: 'Funded',
      txHash: 'tx-created',
      ledger: 7,
      attempts: 0,
      deliveredAt: null,
    });
    expect(JSON.parse(row.payload)).toEqual({
      event: 'voucher_created',
      voucherId: '5',
      status: 'Funded',
      txHash: 'tx-created',
      ledger: 7,
    });
    expect(row.payload).not.toContain(REF);
  });

  it('writes nothing when the projection rolls back', async () => {
    // `beneficiary_ref` missing makes asHex() throw inside the transaction,
    // after the provider stub and before the outbox insert. All three must
    // be rolled back together.
    const malformed = createdEvent({ beneficiary_ref: undefined });

    await expect(new Indexer(fakeLog()).applyEvent(malformed)).rejects.toThrow();

    expect(await prisma.provider.count()).toBe(0);
    expect(await prisma.voucher.count()).toBe(0);
    expect(await prisma.webhookDelivery.count()).toBe(0);
  });

  it('records the refund timestamp used by the daily series', async () => {
    const closedAt = new Date('2026-10-05T12:00:00Z');
    await prisma.provider.create({
      data: {
        address: CLINIC,
        name: 'Ikeja General Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date('2026-09-01T00:00:00Z'),
      },
    });
    await prisma.voucher.create({
      data: {
        id: '1',
        funder: FUNDER,
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 101,
        amount: '30000000',
        status: 'Claimed',
        createdAt: new Date('2026-09-10T00:00:00Z'),
        expiresAt: new Date('2026-09-20T00:00:00Z'),
      },
    });

    await new Indexer(fakeLog()).applyEvent({
      name: 'voucher_refunded',
      fields: { voucher_id: 1n, funder: FUNDER },
      contractId: env.VOUCHER_CONTRACT_ID,
      txHash: 'tx-refund',
      ledger: 42,
      ledgerClosedAt: closedAt,
      id: 'evt-refund',
    });

    const voucher = await prisma.voucher.findUniqueOrThrow({ where: { id: '1' } });
    expect(voucher.status).toBe('Refunded');
    expect(voucher.refundedAt).toEqual(closedAt);

    const row = await prisma.webhookDelivery.findFirstOrThrow({
      where: { event: 'voucher_refunded' },
    });
    expect(row.status).toBe('Refunded');
  });
});

describe('delivery id and attempt headers (#261)', () => {
  it('keeps the same x-sci-delivery across retries and increments x-sci-attempt', async () => {
    const sent: Array<Record<string, string>> = [];
    let first = true;
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      sent.push(init.headers as Record<string, string>);
      if (first) {
        first = false;
        return new Response('down', { status: 500 });
      }
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    await queue({ event: 'voucher_settled', voucherId: '42', status: 'Settled', ledger: 99 });
    const dispatcher = dispatcherWith(fetchImpl, {
      secret: SECRET,
      baseBackoffMs: 0,
      maxBackoffMs: 0,
    });

    expect(await dispatcher.deliverPending()).toBe(0);
    expect(await dispatcher.deliverPending()).toBe(1);

    const row = await prisma.webhookDelivery.findFirstOrThrow();
    expect(sent).toHaveLength(2);
    expect(sent[0]![WEBHOOK_DELIVERY_ID_HEADER]).toBe(row.id);
    expect(sent[1]![WEBHOOK_DELIVERY_ID_HEADER]).toBe(row.id);
    expect(sent[0]![WEBHOOK_ATTEMPT_HEADER]).toBe('1');
    expect(sent[1]![WEBHOOK_ATTEMPT_HEADER]).toBe('2');
  });

  it('sends one signature per key, so a receiver with either key verifies', () => {
    const body = '{"event":"voucher_settled"}';
    const header = webhookSignatureHeader(body, [SECRET, OLD_SECRET]);
    expect(header.split(', ')).toEqual([signWebhook(body, SECRET), signWebhook(body, OLD_SECRET)]);
    // The single-key form is byte-for-byte the old header value.
    expect(webhookSignatureHeader(body, [SECRET])).toBe(signWebhook(body, SECRET));

    const signatures = header.split(', ');
    expect(signatures).toContain(signWebhook(body, OLD_SECRET));
  });

  it('signs a delivery with both configured secrets', async () => {
    const headers: Record<string, string>[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      headers.push(init.headers as Record<string, string>);
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    await queue({ event: 'voucher_created', voucherId: '1', status: 'Funded', ledger: 1 });
    await dispatcherWith(fetchImpl, { secrets: [SECRET, OLD_SECRET] }).deliverPending();

    const body = JSON.stringify({
      event: 'voucher_created',
      voucherId: '1',
      status: 'Funded',
      ledger: 1,
    });
    expect(headers[0]![WEBHOOK_SIGNATURE_HEADER]!.split(', ')).toEqual([
      signWebhook(body, SECRET),
      signWebhook(body, OLD_SECRET),
    ]);
  });
});

describe('per-endpoint secrets and filters (#263)', () => {
  const endpoint = (url: string, extra: object = {}) => ({
    url,
    secrets: [SECRET],
    events: null,
    provider: null,
    ...extra,
  });

  it('writes a row only for the endpoints that asked for the event and clinic', async () => {
    const endpoints = [
      endpoint('https://clinic-a.example/hooks', {
        events: ['voucher_settled'],
        provider: CLINIC,
      }),
      endpoint('https://everyone.example/hooks'),
    ];

    const queueFor = (event: VoucherWebhookEvent): Promise<void> =>
      prisma.$transaction(async (tx) => enqueueWebhook(tx, event, endpoints));

    await queueFor({
      event: 'voucher_created',
      voucherId: '1',
      status: 'Funded',
      ledger: 1,
      provider: CLINIC,
    });
    expect(await prisma.webhookDelivery.findMany({ select: { url: true } })).toEqual([
      { url: 'https://everyone.example/hooks' },
    ]);

    await queueFor({
      event: 'voucher_settled',
      voucherId: '1',
      status: 'Settled',
      ledger: 2,
      provider: CLINIC,
    });
    await queueFor({
      event: 'voucher_settled',
      voucherId: '2',
      status: 'Settled',
      ledger: 3,
      provider: FUNDER,
    });

    const settled = await prisma.webhookDelivery.findMany({
      where: { event: 'voucher_settled' },
      orderBy: [{ ledger: 'asc' }, { url: 'asc' }],
      select: { ledger: true, url: true },
    });
    expect(settled).toEqual([
      { ledger: 2, url: 'https://clinic-a.example/hooks' },
      { ledger: 2, url: 'https://everyone.example/hooks' },
      // Another clinic's settlement reaches only the unfiltered endpoint.
      { ledger: 3, url: 'https://everyone.example/hooks' },
    ]);
  });

  it('matches filters in the helper exactly', () => {
    expect(
      endpointWantsEvent({ events: null, provider: null }, { event: 'x', provider: null }),
    ).toBe(true);
    expect(endpointWantsEvent({ events: ['a'], provider: null }, { event: 'b' })).toBe(false);
    expect(
      endpointWantsEvent({ events: null, provider: CLINIC }, { event: 'a', provider: CLINIC }),
    ).toBe(true);
    expect(
      endpointWantsEvent({ events: null, provider: CLINIC }, { event: 'a', provider: FUNDER }),
    ).toBe(false);
    expect(endpointWantsEvent({ events: null, provider: CLINIC }, { event: 'a' })).toBe(false);
  });

  it('writes no rows when every endpoint filters the event out', async () => {
    const endpoints = [endpoint('https://clinic-a.example/hooks', { events: ['voucher_settled'] })];
    await prisma.$transaction((tx) =>
      enqueueWebhook(
        tx,
        {
          event: 'voucher_created',
          voucherId: 'filtered',
          status: 'Funded',
          ledger: 1,
          provider: CLINIC,
        },
        endpoints,
      ),
    );
    expect(await prisma.webhookDelivery.count()).toBe(0);
  });

  it('signs each endpoint with its own secret', async () => {
    const headers: Record<string, string>[] = [];
    const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
      headers.push(init.headers as Record<string, string>);
      return new Response('ok', { status: 200 });
    }) as unknown as typeof fetch;

    const endpoints = [
      { ...endpoint('https://one.example/hooks'), secrets: [SECRET] },
      { ...endpoint('https://two.example/hooks'), secrets: [OLD_SECRET] },
    ];
    await prisma.$transaction(async (tx) =>
      enqueueWebhook(
        tx,
        { event: 'voucher_created', voucherId: '1', status: 'Funded', ledger: 1 },
        endpoints,
      ),
    );

    await dispatcherWith(fetchImpl, { endpoints, secrets: [SECRET] }).deliverPending();

    const body = JSON.stringify({
      event: 'voucher_created',
      voucherId: '1',
      status: 'Funded',
      ledger: 1,
    });
    expect(headers.map((h) => h[WEBHOOK_SIGNATURE_HEADER])).toEqual([
      signWebhook(body, SECRET),
      signWebhook(body, OLD_SECRET),
    ]);
  });
});

describe('private destinations (#264)', () => {
  const privateHost = async () => [{ address: '169.254.169.254', family: 4 }];
  const publicHost = async () => [{ address: '93.184.216.34', family: 4 }];

  it('refuses and abandons a delivery to a private address without dialling it', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    await queue({ event: 'voucher_settled', voucherId: '1', status: 'Settled', ledger: 1 });

    const delivered = await dispatcherWith(fetchImpl, {
      secret: SECRET,
      allowPrivate: false,
      resolveHost: privateHost,
    }).deliverPending();

    expect(delivered).toBe(0);
    expect(fetchImpl).not.toHaveBeenCalled();
    const row = await prisma.webhookDelivery.findFirstOrThrow();
    expect(row.abandonedAt).not.toBeNull();
    expect(row.lastError).toContain('169.254.169.254 is a private');
  });

  it('delivers to a public address when the guard is on', async () => {
    const fetchImpl = vi.fn(
      async () => new Response('ok', { status: 200 }),
    ) as unknown as typeof fetch;
    await queue({ event: 'voucher_settled', voucherId: '1', status: 'Settled', ledger: 1 });

    const delivered = await dispatcherWith(fetchImpl, {
      secret: SECRET,
      allowPrivate: false,
      resolveHost: publicHost,
    }).deliverPending();

    expect(delivered).toBe(1);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it('treats a resolver failure as retryable, not as a private address', async () => {
    const fetchImpl = vi.fn() as unknown as typeof fetch;
    await queue({ event: 'voucher_settled', voucherId: '1', status: 'Settled', ledger: 1 });

    await dispatcherWith(fetchImpl, {
      secret: SECRET,
      allowPrivate: false,
      resolveHost: async () => {
        throw new Error('ENOTFOUND');
      },
    }).deliverPending();

    const row = await prisma.webhookDelivery.findFirstOrThrow();
    expect(row.abandonedAt).toBeNull();
    expect(row.lastError).toContain('could not resolve');
  });
});

describe('WebhookDispatcher lifecycle', () => {
  it('stops cleanly even when the loop was never started', async () => {
    const dispatcher = dispatcherWith(vi.fn() as unknown as typeof fetch);
    await expect(dispatcher.stop()).resolves.toBeUndefined();
    dispatcher.start();
    await expect(dispatcher.stop()).resolves.toBeUndefined();
  });

  it('runs a delivery cycle on its interval and stops cleanly', async () => {
    vi.useFakeTimers();
    try {
      const dispatcher = new WebhookDispatcher(fakeLog(), {
        urls: ['https://clinic.example/hooks'],
        secret: SECRET,
        intervalMs: 1_000,
      });
      const deliver = vi.spyOn(dispatcher, 'deliverPending').mockResolvedValue(0);

      dispatcher.start();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(deliver).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1_000);
      expect(deliver).toHaveBeenCalledTimes(2);

      await dispatcher.stop();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(deliver).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps cycling after a failed delivery cycle', async () => {
    vi.useFakeTimers();
    try {
      const dispatcher = new WebhookDispatcher(fakeLog(), {
        urls: ['https://clinic.example/hooks'],
        secret: SECRET,
        intervalMs: 1_000,
      });
      const deliver = vi
        .spyOn(dispatcher, 'deliverPending')
        .mockRejectedValueOnce(new Error('database unavailable'))
        .mockResolvedValue(0);

      dispatcher.start();
      await vi.advanceTimersByTimeAsync(2_000);
      expect(deliver).toHaveBeenCalledTimes(2);
      await dispatcher.stop();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not schedule anything when no endpoint is configured', async () => {
    vi.useFakeTimers();
    try {
      const dispatcher = new WebhookDispatcher(fakeLog(), {
        urls: [],
        secret: SECRET,
        intervalMs: 1_000,
      });
      const deliver = vi.spyOn(dispatcher, 'deliverPending').mockResolvedValue(0);
      dispatcher.start();
      await vi.advanceTimersByTimeAsync(5_000);
      expect(deliver).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('per-subscription retry policy (#443)', () => {
  it('computes exponential, linear and fixed delays with the same cap', () => {
    const policy = { baseMs: 1_000, maxMs: 5_000 };
    expect(
      [1, 2, 3, 4].map((n) => retryDelayMs(n, { ...policy, strategy: 'exponential' })),
    ).toEqual([1_000, 2_000, 4_000, 5_000]);
    expect([1, 2, 3, 4].map((n) => retryDelayMs(n, { ...policy, strategy: 'linear' }))).toEqual([
      1_000, 2_000, 3_000, 4_000,
    ]);
    expect([1, 2, 3, 4].map((n) => retryDelayMs(n, { ...policy, strategy: 'fixed' }))).toEqual([
      1_000, 1_000, 1_000, 1_000,
    ]);
    expect(backoffMs(3, 1_000, 5_000, 'linear')).toBe(3_000);
    expect(backoffMs(3, 1_000, 5_000, 'fixed')).toBe(1_000);
  });

  it('uses the endpoint retry count and linear backoff for its deliveries', async () => {
    const url = 'https://clinic.example/hooks';
    const now = new Date('2026-12-23T00:00:00Z');
    const fetchImpl = vi.fn(
      async () => new Response('down', { status: 503 }),
    ) as unknown as typeof fetch;
    await prisma.webhookDelivery.create({
      data: {
        id: 'retry-policy-row',
        url,
        event: 'voucher_settled',
        voucherId: '1',
        status: 'Settled',
        ledger: 1,
        payload: '{}',
        nextAttemptAt: now,
      },
    });
    const dispatcher = dispatcherWith(fetchImpl, {
      secret: SECRET,
      now: () => now,
      endpoints: [
        {
          url,
          secrets: [SECRET],
          events: null,
          provider: null,
          retry: { maxAttempts: 3, strategy: 'linear', baseMs: 1_000, maxMs: 10_000 },
        },
      ],
    });

    await dispatcher.deliverPending();
    let row = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: 'retry-policy-row' } });
    expect(row.attempts).toBe(1);
    expect(row.abandonedAt).toBeNull();
    expect(row.nextAttemptAt).toEqual(new Date(now.getTime() + 1_000));

    // The second failure waits 2 * baseMs under linear backoff.
    row = await prisma.webhookDelivery.update({
      where: { id: 'retry-policy-row' },
      data: { nextAttemptAt: now },
    });
    await dispatcher.deliverPending();
    row = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: 'retry-policy-row' } });
    expect(row.attempts).toBe(2);
    expect(row.nextAttemptAt).toEqual(new Date(now.getTime() + 2_000));

    // The third failure reaches maxAttempts and abandons the delivery.
    await prisma.webhookDelivery.update({
      where: { id: 'retry-policy-row' },
      data: { nextAttemptAt: now },
    });
    await dispatcher.deliverPending();
    row = await prisma.webhookDelivery.findUniqueOrThrow({ where: { id: 'retry-policy-row' } });
    expect(row.attempts).toBe(3);
    expect(row.abandonedAt).not.toBeNull();
  });
});
