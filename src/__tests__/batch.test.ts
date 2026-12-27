import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { MAX_BATCH_SIZE } from '../routes/batch.js';

let app: FastifyInstance;

/** A unique client address per test, so one test's budget never leaks into another. */
let clientId = 0;
function nextIp(): string {
  const id = ++clientId;
  return `10.231.${(id >>> 8) & 255}.${id & 255}`;
}

async function postBatch(
  body: unknown,
  headers: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown>; headers: Record<string, unknown> }> {
  const res = await app.inject({
    method: 'POST',
    url: '/v1/batch',
    headers: { 'x-forwarded-for': nextIp(), 'content-type': 'application/json', ...headers },
    payload: JSON.stringify(body),
  });
  return {
    status: res.statusCode,
    body: res.json() as Record<string, unknown>,
    headers: res.headers as Record<string, unknown>,
  };
}

type Result = { status: number; body: Record<string, unknown> };
const resultsOf = (body: Record<string, unknown>): Result[] => body.results as Result[];

const PROVIDER = 'GBBBTESTBATCHPROVIDERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
const VOUCHER_ID = 'batch-fixture-voucher-1';
const MISSING_VOUCHER_ID = 'batch-fixture-missing';

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();

  await prisma.provider.upsert({
    where: { address: PROVIDER },
    create: {
      address: PROVIDER,
      name: 'Batch Fixture Clinic',
      country: 'KE',
      status: 'Active',
      registeredAt: new Date('2026-01-01T00:00:00.000Z'),
    },
    update: {},
  });
  await prisma.voucher.upsert({
    where: { id: VOUCHER_ID },
    create: {
      id: VOUCHER_ID,
      seq: BigInt(0),
      funder: 'GBBBTESTBATCHFUNDERAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA',
      beneficiaryRef: 'b'.repeat(64),
      providerAddress: PROVIDER,
      serviceCode: 101,
      amount: '30000000',
      status: 'Funded',
      createdAt: new Date('2026-01-02T00:00:00.000Z'),
      expiresAt: new Date('2026-01-09T00:00:00.000Z'),
    },
    update: {},
  });
});

afterAll(async () => {
  await prisma.voucher.deleteMany({ where: { id: { startsWith: 'batch-fixture' } } });
  await prisma.provider.deleteMany({ where: { address: PROVIDER } });
  await app.close();
});

describe('POST /v1/batch', () => {
  it('runs mixed-resource reads and returns their responses in request order', async () => {
    const [voucher, provider, stats] = await Promise.all([
      app.inject({ method: 'GET', url: `/v1/vouchers/${VOUCHER_ID}` }),
      app.inject({ method: 'GET', url: `/v1/providers/${PROVIDER}` }),
      app.inject({ method: 'GET', url: '/v1/stats' }),
    ]);

    const { status, body, headers } = await postBatch({
      requests: [
        { path: `/v1/vouchers/${VOUCHER_ID}` },
        { path: `/v1/providers/${PROVIDER}` },
        { url: '/v1/stats' },
      ],
    });

    expect(status).toBe(200);
    expect(headers['cache-control']).toBe('no-store');
    expect(resultsOf(body)).toEqual([
      { status: voucher.statusCode, body: voucher.json() },
      { status: provider.statusCode, body: provider.json() },
      { status: stats.statusCode, body: stats.json() },
    ]);
  });

  it('accepts a bare path string and the unversioned alias', async () => {
    const direct = await app.inject({ method: 'GET', url: `/v1/vouchers/${VOUCHER_ID}` });
    const { status, body } = await postBatch({
      requests: [String(`/vouchers/${VOUCHER_ID}`)],
    });
    expect(status).toBe(200);
    expect(resultsOf(body)).toEqual([{ status: direct.statusCode, body: direct.json() }]);
  });

  it('keeps independent failures in their own result slots', async () => {
    const { status, body } = await postBatch({
      requests: [
        { path: `/v1/vouchers/${MISSING_VOUCHER_ID}` },
        { path: `/v1/vouchers/${VOUCHER_ID}` },
        { path: '/v1/vouchers' },
        { path: '/v1/vouchers/not-a-real/sub/path' },
      ],
    });

    expect(status).toBe(200);
    const results = resultsOf(body);
    expect(results.map((r) => r.status)).toEqual([404, 200, 400, 404]);
    expect(results[0]!.body.error).toBe('voucher_not_found');
    expect(results[1]!.body.id).toBe(VOUCHER_ID);
    expect(results[2]!.body.error).toBe('filter_required');
    expect(results[3]!.body.error).toBe('route_not_found');
  });

  it('validates each sub-request path and method independently', async () => {
    const { status, body } = await postBatch({
      requests: [
        { path: `/v1/vouchers/${VOUCHER_ID}` },
        { path: 'https://evil.example/v1/vouchers/1' },
        { path: '//evil.example/v1/vouchers/1' },
        { path: '/v1/stream' },
        { path: '/v1/metrics' },
        { path: '/v1/vouchers.csv' },
        { path: '/v1/openapi.json' },
        { method: 'POST', path: '/v1/vouchers/1' },
        { method: 'GET', path: `/v1/vouchers/${MISSING_VOUCHER_ID}` },
        42,
        { path: '/v1/vouchers/1', url: '/v1/vouchers/1' },
      ],
    });

    expect(status).toBe(200);
    const results = resultsOf(body);
    expect(results[0]!.status).toBe(200);
    for (const index of [1, 2, 3, 4, 5, 6, 7, 9, 10]) {
      expect(results[index]!.status, `request ${index}`).toBe(400);
      expect(results[index]!.body.error).toBe('invalid_query');
    }
    expect(results[8]!.status).toBe(404);
  });

  it('rejects every malformed path shape in its own slot', async () => {
    const { status, body } = await postBatch({
      requests: [
        { method: 123, path: '/v1/health' },
        { path: 123 },
        { path: '' },
        { path: `/v1/health/${'a'.repeat(2049)}` },
        { path: '/v1/health\u0001' },
        { path: '/v1/health#fragment' },
        { path: '/v1/health\\extra' },
        { path: '/v1/../health' },
        { path: '/v1' },
        { path: `/v1/${'x'.repeat(10)}\u0000` },
      ],
    });

    expect(status).toBe(200);
    const results = resultsOf(body);
    expect(results).toHaveLength(10);
    for (const [index, result] of results.entries()) {
      expect(result.status, `request ${index}`).toBe(400);
      expect(result.body.error).toBe('invalid_query');
    }
  });

  it(`caps a batch at ${MAX_BATCH_SIZE} sub-requests`, async () => {
    const tooMany = await postBatch({
      requests: Array.from({ length: MAX_BATCH_SIZE + 1 }, () => ({ path: '/v1/health' })),
    });
    expect(tooMany.status).toBe(400);
    expect(tooMany.body.error).toBe('invalid_query');

    const atCap = await postBatch({
      requests: Array.from({ length: MAX_BATCH_SIZE }, () => ({ path: '/v1/health' })),
    });
    expect(atCap.status).toBe(200);
    expect(resultsOf(atCap.body)).toHaveLength(MAX_BATCH_SIZE);
    expect(resultsOf(atCap.body).every((r) => r.status === 200)).toBe(true);
  });

  it('rejects an empty or malformed batch envelope', async () => {
    for (const requestBody of [{}, { requests: [] }, { requests: 'not-an-array' }, null]) {
      const { status, body } = await postBatch(requestBody);
      expect(status).toBe(400);
      expect(body.error).toBe('invalid_query');
      expect(Array.isArray(body.details)).toBe(true);
    }
  });

  it('rate-limits each sub-request independently against its own route', async () => {
    // The providers list route allows 30 requests a minute per client. Two
    // batches of 20 with the same client address therefore spend 40 units of
    // that route's budget: the first batch succeeds, and the second answers
    // 200 for the first 10 entries and 429 for the rest — the failure stays
    // inside the throttled entries rather than rejecting the whole batch.
    const ip = nextIp();
    const requests = Array.from({ length: MAX_BATCH_SIZE }, () => ({
      path: '/v1/providers?limit=1',
    }));

    const first = await postBatch({ requests }, { 'x-forwarded-for': ip });
    expect(first.status).toBe(200);
    expect(resultsOf(first.body).map((r) => r.status)).toEqual(
      Array.from({ length: MAX_BATCH_SIZE }, () => 200),
    );

    const second = await postBatch({ requests }, { 'x-forwarded-for': ip });
    expect(second.status).toBe(200);
    const statuses = resultsOf(second.body).map((r) => r.status);
    expect(statuses.slice(0, 10)).toEqual(Array.from({ length: 10 }, () => 200));
    expect(statuses.slice(10)).toEqual(Array.from({ length: 10 }, () => 429));
    expect(resultsOf(second.body)[10]!.body.error).toBe('rate_limited');

    // The same client is now throttled on a direct GET too: the batch used
    // the real route's budget, not a separate one of its own.
    const direct = await app.inject({
      method: 'GET',
      url: '/v1/providers?limit=1',
      headers: { 'x-forwarded-for': ip },
    });
    expect(direct.statusCode).toBe(429);
  });

  it('forwards the API key so a keyed client uses its keyed budget', async () => {
    const ip = nextIp();
    const res = await app.inject({
      method: 'POST',
      url: '/v1/batch',
      headers: {
        'x-forwarded-for': ip,
        'x-api-key': 'test-api-key-for-rate-limit-tests',
        'content-type': 'application/json',
      },
      payload: JSON.stringify({ requests: [{ path: '/v1/health' }] }),
    });
    expect(res.statusCode).toBe(200);
    expect(resultsOf(res.json() as Record<string, unknown>)[0]!.status).toBe(200);
  });

  it('serves the legacy /batch alias with its deprecation headers', async () => {
    const res = await app.inject({
      method: 'POST',
      url: '/batch',
      headers: { 'x-forwarded-for': nextIp(), 'content-type': 'application/json' },
      payload: JSON.stringify({ requests: [{ path: '/v1/health' }] }),
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers.deprecation).toBe('true');
    expect(String(res.headers.link)).toContain('rel="successor-version"');
  });

  it('allows POST in CORS preflight for browser clients', async () => {
    const res = await app.inject({
      method: 'OPTIONS',
      url: '/v1/batch',
      headers: {
        origin: 'https://example.com',
        'access-control-request-method': 'POST',
        'access-control-request-headers': 'content-type',
      },
    });
    expect(res.statusCode).toBe(204);
    expect(String(res.headers['access-control-allow-methods'])).toContain('POST');
  });

  it('is not cached and is listed in the committed OpenAPI document', async () => {
    const spec = (await app.inject({ method: 'GET', url: '/openapi.json' })).json() as {
      paths: Record<string, Record<string, unknown>>;
    };
    expect(spec.paths['/v1/batch']!.post).toBeDefined();
    expect(spec.paths['/batch']!.post).toBeDefined();
  });
});
