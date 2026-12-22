import type { FastifyBaseLogger } from 'fastify';
import { afterAll, describe, expect, it, vi } from 'vitest';

import { start as startApi } from '../api.js';
import { prisma } from '../db.js';
import { start as startWebhooks } from '../webhook-worker.js';
import { start as startWorker } from '../worker.js';

import { expectHealthBody } from './health-body.js';

afterAll(async () => {
  await prisma.$disconnect();
});

describe('separate API and indexer processes', () => {
  it('serves the API on its own, with no indexer running', async () => {
    const app = await startApi({ port: 0, host: '127.0.0.1' });
    try {
      const res = await app.inject({ method: 'GET', url: '/health' });
      expect(res.statusCode).toBe(200);
      expectHealthBody(res.json());
    } finally {
      await app.close();
    }
  });

  it('starts and stops the indexer on its own, with no API', async () => {
    await prisma.indexerState.upsert({
      where: { id: 1 },
      create: { id: 1, lastLedger: 100 },
      update: { lastLedger: 100, leaseOwner: null, leaseExpiresAt: null },
    });
    const info = vi.fn();
    const log = {
      info,
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as FastifyBaseLogger;

    const indexer = await startWorker({ logger: log });
    try {
      expect(info).toHaveBeenCalledWith({ network: 'testnet' }, 'sci-healthcare indexer running');
      // Webhook delivery is its own service, so the indexer process does not
      // start a dispatcher.
      expect(info).not.toHaveBeenCalledWith(expect.anything(), 'webhook delivery started');
    } finally {
      await indexer.stop();
    }
  });

  it('runs webhook delivery on its own, with no API or indexer', async () => {
    const info = vi.fn();
    const log = {
      info,
      warn: vi.fn(),
      error: vi.fn(),
      debug: vi.fn(),
    } as unknown as FastifyBaseLogger;

    const webhooks = await startWebhooks({ logger: log });
    try {
      expect(info).toHaveBeenCalledWith(
        { network: 'testnet' },
        'sci-healthcare webhook worker running',
      );
      expect(info).toHaveBeenCalledWith(
        expect.objectContaining({ endpoints: expect.any(Number) }),
        'webhook delivery started',
      );
    } finally {
      await webhooks.stop();
    }
  });
});
