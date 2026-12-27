import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { FastifyInstance } from 'fastify';

// Simulate production defaults: private and loopback destinations are refused.
vi.mock('../env.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../env.js')>();
  return { ...actual, WEBHOOK_ALLOW_PRIVATE: false };
});

import { buildApp } from '../app.js';
import { prisma } from '../db.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
}, 30_000);

afterAll(async () => {
  await app.close();
  await prisma.$disconnect();
});

describe('POST /webhooks/test unsafe destinations', () => {
  it('rejects a private destination with invalid_url', async () => {
    const fetchMock = vi.spyOn(globalThis, 'fetch');
    try {
      const res = await app.inject({
        method: 'POST',
        url: '/v1/webhooks/test',
        payload: { url: 'http://127.0.0.1:9/internal', secret: '0123456789abcdef' },
      });
      expect(res.statusCode).toBe(400);
      expect(res.json().error).toBe('invalid_url');
      expect(fetchMock).not.toHaveBeenCalled();
    } finally {
      fetchMock.mockRestore();
    }
  });
});
