import { createServer, type IncomingHttpHeaders, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';

import type { FastifyBaseLogger } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * End-to-end webhook delivery (#460).
 *
 * The pipeline under test is the real one: a decoded on-chain event goes
 * through `Indexer.applyEvent`, which projects it and queues a delivery in
 * the same transaction, and then `WebhookDispatcher` posts it to a live HTTP
 * endpoint. The endpoint fails the first attempt so the retry path, the
 * stable delivery id, the attempt counter and the signature are all seen on
 * the wire.
 *
 * `WEBHOOK_URLS` is repointed at the local server before the application
 * modules are imported, because the configured endpoint list is read once at
 * boot.
 */

const CLINIC = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
const FUNDER = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
const REF = '72676a6f4fff92b09ab1c6368672b05112062f683014d07c9518d4141d094745';

type AppModules = {
  prisma: typeof import('../db.js').prisma;
  env: typeof import('../env.js').env;
  Indexer: typeof import('../stellar/indexer.js').Indexer;
  WebhookDispatcher: typeof import('../lib/webhooks.js').WebhookDispatcher;
  signWebhook: typeof import('../lib/webhook-signature.js').signWebhook;
  WEBHOOK_SIGNATURE_HEADER: typeof import('../lib/webhook-signature.js').WEBHOOK_SIGNATURE_HEADER;
  WEBHOOK_DELIVERY_ID_HEADER: typeof import('../lib/webhooks.js').WEBHOOK_DELIVERY_ID_HEADER;
  WEBHOOK_ATTEMPT_HEADER: typeof import('../lib/webhooks.js').WEBHOOK_ATTEMPT_HEADER;
};

type Received = {
  headers: IncomingHttpHeaders;
  body: string;
};

let server: Server;
let modules: AppModules;
let received: Received[] = [];
let failuresRemaining = 0;

function fakeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger;
}

/** Reads the request body, then answers as the test scenario asked. */
function listenOnMockEndpoint(): Promise<string> {
  server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', (chunk: Buffer) => chunks.push(chunk));
    req.on('end', () => {
      received.push({ headers: req.headers, body: Buffer.concat(chunks).toString('utf8') });
      if (failuresRemaining > 0) {
        failuresRemaining -= 1;
        res.writeHead(500, { 'content-type': 'text/plain' });
        res.end('retry later');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/plain' });
      res.end('ok');
    });
  });
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo;
      resolve(`http://127.0.0.1:${port}/webhooks`);
    });
  });
}

beforeAll(async () => {
  const url = await listenOnMockEndpoint();
  // Read by env.ts at import time; reset the module graph so the indexer and
  // dispatcher see this endpoint and the test secret.
  process.env.WEBHOOK_URLS = url;
  process.env.WEBHOOK_SECRET = 'integration-webhook-secret-0123456789';
  vi.resetModules();
  modules = {
    prisma: (await import('../db.js')).prisma,
    env: (await import('../env.js')).env,
    Indexer: (await import('../stellar/indexer.js')).Indexer,
    WebhookDispatcher: (await import('../lib/webhooks.js')).WebhookDispatcher,
    signWebhook: (await import('../lib/webhook-signature.js')).signWebhook,
    WEBHOOK_SIGNATURE_HEADER: (await import('../lib/webhook-signature.js'))
      .WEBHOOK_SIGNATURE_HEADER,
    WEBHOOK_DELIVERY_ID_HEADER: (await import('../lib/webhooks.js')).WEBHOOK_DELIVERY_ID_HEADER,
    WEBHOOK_ATTEMPT_HEADER: (await import('../lib/webhooks.js')).WEBHOOK_ATTEMPT_HEADER,
  };
});

beforeEach(async () => {
  received = [];
  failuresRemaining = 0;
  await modules.prisma.webhookDelivery.deleteMany();
  await modules.prisma.receipt.deleteMany();
  await modules.prisma.voucher.deleteMany();
  await modules.prisma.service.deleteMany();
  await modules.prisma.provider.deleteMany();
  await modules.prisma.contractEvent.deleteMany();
});

afterEach(async () => {
  await modules.prisma.webhookDelivery.deleteMany();
  await modules.prisma.receipt.deleteMany();
  await modules.prisma.voucher.deleteMany();
  await modules.prisma.service.deleteMany();
  await modules.prisma.provider.deleteMany();
  await modules.prisma.contractEvent.deleteMany();
});

afterAll(async () => {
  await modules?.prisma.$disconnect();
  await new Promise<void>((resolve, reject) => {
    server.close((err) => (err ? reject(err) : resolve()));
  });
});

function voucherCreatedEvent() {
  return {
    name: 'voucher_created',
    fields: {
      voucher_id: 1n,
      provider: CLINIC,
      funder: FUNDER,
      beneficiary_ref: Buffer.from(REF, 'hex'),
      service_code: 101,
      amount: 30_000_000n,
      created_at: 1n,
      expires_at: 2n,
    },
    contractId: modules.env.VOUCHER_CONTRACT_ID,
    txHash: 'tx-e2e-created',
    ledger: 7,
    ledgerClosedAt: new Date('2026-10-01T00:00:00Z'),
    id: 'evt-e2e-created',
  };
}

describe('webhook delivery end-to-end (#460)', () => {
  it('ingests an event, retries a failing endpoint, then delivers the signed body', async () => {
    failuresRemaining = 1;

    await new modules.Indexer(fakeLog()).applyEvent(voucherCreatedEvent());

    const row = await modules.prisma.webhookDelivery.findFirstOrThrow();
    expect(row.url).toBe(process.env.WEBHOOK_URLS);
    expect(row.deliveredAt).toBeNull();
    expect(row.attempts).toBe(0);

    const dispatcher = new modules.WebhookDispatcher(fakeLog(), {
      // Retry at once, so the test does not wait on the production backoff.
      baseBackoffMs: 0,
      maxBackoffMs: 0,
    });

    expect(await dispatcher.deliverPending()).toBe(0);
    expect(received).toHaveLength(1);
    expect(received[0]!.headers[modules.WEBHOOK_ATTEMPT_HEADER]).toBe('1');

    // Still pending, now with a backoff that has already elapsed.
    let stored = await modules.prisma.webhookDelivery.findUniqueOrThrow({ where: { id: row.id } });
    expect(stored.deliveredAt).toBeNull();
    expect(stored.lastError).toBe('HTTP 500');
    expect(stored.attempts).toBe(1);

    expect(await dispatcher.deliverPending()).toBe(1);
    expect(received).toHaveLength(2);
    expect(received[1]!.headers[modules.WEBHOOK_ATTEMPT_HEADER]).toBe('2');

    // The receiver sees the same delivery id on both attempts, so it can
    // ignore the first copy if the failure happened after it processed it.
    expect(received[0]!.headers[modules.WEBHOOK_DELIVERY_ID_HEADER]).toBe(row.id);
    expect(received[1]!.headers[modules.WEBHOOK_DELIVERY_ID_HEADER]).toBe(row.id);

    const expectedBody = JSON.stringify({
      event: 'voucher_created',
      voucherId: '1',
      status: 'Funded',
      txHash: 'tx-e2e-created',
      ledger: 7,
    });
    for (const request of received) {
      expect(request.body).toBe(expectedBody);
      expect(request.headers[modules.WEBHOOK_SIGNATURE_HEADER]).toBe(
        modules.signWebhook(expectedBody, process.env.WEBHOOK_SECRET!),
      );
      // The wire format never carries the beneficiary reference.
      expect(request.body).not.toContain(REF);
    }

    stored = await modules.prisma.webhookDelivery.findUniqueOrThrow({ where: { id: row.id } });
    expect(stored.attempts).toBe(2);
    expect(stored.deliveredAt).not.toBeNull();
    expect(stored.lastError).toBeNull();
    expect(await modules.prisma.webhookDelivery.count()).toBe(1);

    // Delivered rows are not sent again.
    expect(await dispatcher.deliverPending()).toBe(0);
    expect(received).toHaveLength(2);
  });

  it('keeps the retry row pending when the endpoint is unreachable', async () => {
    const dispatcher = new modules.WebhookDispatcher(fakeLog(), {
      urls: ['http://127.0.0.1:1/webhooks'],
      secret: process.env.WEBHOOK_SECRET!,
      baseBackoffMs: 60_000,
      maxBackoffMs: 60_000,
    });

    await modules.prisma.webhookDelivery.create({
      data: {
        id: 'evt-unreachable',
        url: 'http://127.0.0.1:1/webhooks',
        event: 'voucher_created',
        voucherId: '1',
        status: 'Funded',
        ledger: 8,
        payload: '{}',
        nextAttemptAt: new Date(Date.now() - 1_000),
      },
    });

    expect(await dispatcher.deliverPending()).toBe(0);
    const stored = await modules.prisma.webhookDelivery.findUniqueOrThrow({
      where: { id: 'evt-unreachable' },
    });
    expect(stored.deliveredAt).toBeNull();
    expect(stored.abandonedAt).toBeNull();
    expect(stored.attempts).toBe(1);
    expect(stored.lastError).toBeTruthy();
    expect(stored.nextAttemptAt.getTime()).toBeGreaterThan(Date.now());
  });
});
