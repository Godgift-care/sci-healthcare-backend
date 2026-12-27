import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../db.js';
import { env, schema } from '../env.js';
import { WebhookCircuit, WebhookDispatcher } from '../lib/webhooks.js';

const log = { info() {}, warn() {}, error() {}, debug() {} } as unknown as FastifyBaseLogger;
const URL_ = 'https://clinic.example.test/webhooks';

async function seed(count: number) {
  for (let i = 0; i < count; i += 1) {
    await prisma.webhookDelivery.create({
      data: {
        id: `c421-${i}`,
        url: URL_,
        event: 'voucher_settled',
        ledger: 1,
        payload: '{}',
        nextAttemptAt: new Date(0),
      },
    });
  }
}

/** Delivers one batch and reports the most requests that were in flight at once. */
async function deliver(options: { concurrency?: number; batchSize?: number }) {
  let inFlight = 0;
  let peak = 0;
  const fetchImpl = (async () => {
    inFlight += 1;
    peak = Math.max(peak, inFlight);
    await new Promise((resolve) => setTimeout(resolve, 25));
    inFlight -= 1;
    return new Response('ok');
  }) as typeof fetch;
  const dispatcher = new WebhookDispatcher(log, {
    urls: [URL_],
    secret: 'test-webhook-secret-0123456789',
    fetchImpl,
    circuit: new WebhookCircuit(),
    resolveHost: async () => [{ address: '93.184.216.34', family: 4 }],
    ...options,
  });
  return { delivered: await dispatcher.deliverPending(), peak };
}

beforeEach(async () => {
  await prisma.webhookDelivery.deleteMany();
});

afterAll(async () => {
  await prisma.webhookDelivery.deleteMany();
});

describe('concurrency and batch size settings (#421)', () => {
  it('defaults to the previous behaviour', () => {
    expect(env.WEBHOOK_DELIVERY_CONCURRENCY).toBe(1);
    expect(env.WEBHOOK_DELIVERY_BATCH_SIZE).toBe(50);
    expect(env.EVENT_PRUNE_BATCH_SIZE).toBe(500);
  });

  it.each([
    ['WEBHOOK_DELIVERY_CONCURRENCY', ['0', '17', '1.5']],
    ['WEBHOOK_DELIVERY_BATCH_SIZE', ['0', '501']],
    ['EVENT_PRUNE_BATCH_SIZE', ['0', '5001']],
  ])('bounds %s', (name, values) => {
    for (const value of values) {
      const result = schema.safeParse({ ...process.env, [name]: value });
      expect(result.error?.issues.map((i) => i.path.join('.'))).toContain(name);
    }
  });

  it('delivers one at a time by default', async () => {
    await seed(4);
    expect(await deliver({})).toEqual({ delivered: 4, peak: 1 });
  });

  it('runs up to the configured number of deliveries at once', async () => {
    await seed(7);
    expect(await deliver({ concurrency: 3 })).toEqual({ delivered: 7, peak: 3 });
  });

  it('takes at most one batch per pass', async () => {
    await seed(5);
    expect((await deliver({ batchSize: 2 })).delivered).toBe(2);
  });
});
