import { readdirSync, readFileSync } from 'node:fs';
import { connect } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';

import { API_ERROR_CODES } from '../../packages/client/src/types.js';
import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { ApiError, clientErrorResponse, errorEnvelope, PROBLEM_TITLES } from '../lib/errors.js';

/** RFC 9457 problem details on every error path (#472). */

const ADDRESS = 'GA64IEGSITBY4EVMROLT24OV4CT7X2LWARAXNRRILIQLQ2CEFTPJWS4P';
const SRC = path.resolve(fileURLToPath(import.meta.url), '../..');
const CATALOGUE = readFileSync(path.join(SRC, '../docs/errors.md'), 'utf8');

let app: FastifyInstance;
let client = 0;

const send = (url: string, method: 'GET' | 'POST' = 'GET', headers: Record<string, string> = {}) =>
  app.inject({
    method,
    url,
    headers: { 'x-forwarded-for': `10.247.0.${++client}`, ...headers },
  });

type Response = Awaited<ReturnType<typeof send>>;

function expectProblem(res: Response, status: number, code: string, instance: string): void {
  expect(res.statusCode).toBe(status);
  expect(res.headers['content-type']).toBe('application/problem+json; charset=utf-8');
  const body = res.json() as Record<string, unknown>;
  expect(body).toMatchObject({
    title: PROBLEM_TITLES[code],
    status,
    instance,
    error: code,
  });
  expect(body.type).toMatch(new RegExp(`/docs/errors\\.md#${code}$`));
  expect(body.detail).not.toBe('');
  // The older name for the same text; the two must never disagree.
  expect(body.message).toBe(body.detail);
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterEach(() => {
  vi.restoreAllMocks();
});

afterAll(async () => {
  await app.close();
});

describe('every error path answers with a problem', () => {
  const cases: [string, string, number, string, string][] = [
    ['a handler’s validation', '/v1/vouchers?limit=0', 400, 'invalid_query', '/v1/vouchers'],
    ['a schema validation', '/v1/stats/funnel?country=x', 400, 'bad_request', '/v1/stats/funnel'],
    ['a missing filter', '/v1/vouchers', 400, 'filter_required', '/v1/vouchers'],
    ['a missing record', '/v1/vouchers/none', 404, 'voucher_not_found', '/v1/vouchers/none'],
    ['an unversioned alias', '/vouchers/none', 404, 'voucher_not_found', '/vouchers/none'],
    ['an unknown route', '/v1/nope?a=1', 404, 'route_not_found', '/v1/nope'],
    ['a URL that cannot be decoded', '/v1/%zz', 400, 'bad_request', '/v1/%zz'],
  ];
  for (const [name, url, status, code, instance] of cases) {
    it(name, async () => {
      expectProblem(await send(url), status, code, instance);
    });
  }

  it('a parameter too long to route', async () => {
    const url = `/v1/providers/${'a'.repeat(200)}`;
    const res = await send(url);
    expectProblem(res, 414, 'bad_request', url);
    expect(res.headers['x-request-id']).toBeDefined();
  });

  it('a wrong method, keeping Allow', async () => {
    const res = await send('/v1/vouchers', 'POST');
    expectProblem(res, 405, 'method_not_allowed', '/v1/vouchers');
    expect(res.headers.allow).toBe('GET, HEAD');
  });

  it('a clinic lookup whose response schema used to strip the body', async () => {
    for (const route of ['stats', 'services']) {
      const url = `/v1/providers/${ADDRESS}/${route}`;
      expectProblem(await send(url), 404, 'provider_not_found', url);
    }
  });

  it('a crash, without its cause', async () => {
    vi.spyOn(prisma.voucher, 'findUnique').mockRejectedValue(new Error('secret cause'));
    const res = await send('/v1/vouchers/1');
    expectProblem(res, 500, 'internal_error', '/v1/vouchers/1');
    expect(res.body).not.toContain('secret cause');
  });

  it('a spent rate limit', async () => {
    const headers = { 'x-forwarded-for': '10.246.0.1' };
    let res = await send('/v1/providers', 'GET', headers);
    for (let i = 0; i < 200 && res.statusCode !== 429; i += 1) {
      res = await send('/v1/providers', 'GET', headers);
    }
    expectProblem(res, 429, 'rate_limited', '/v1/providers');
    expect(res.headers['retry-after']).toBeDefined();
  });

  it('maintenance mode', async () => {
    const down = await buildApp({ logger: false, maintenanceMode: true });
    try {
      const res = await down.inject({ method: 'GET', url: '/v1/providers' });
      expectProblem(res, 503, 'maintenance_mode', '/v1/providers');
      expect(res.headers['retry-after']).toBeDefined();
    } finally {
      await down.close();
    }
  });

  it('a request Node cannot parse', async () => {
    const server = await buildApp({ logger: false });
    try {
      const { port } = new URL(await server.listen({ port: 0, host: '127.0.0.1' }));
      const raw = await new Promise<string>((resolve, reject) => {
        const socket = connect(Number(port), '127.0.0.1', () => socket.write('BOGUS\r\n\r\n'));
        let text = '';
        socket.on('data', (chunk) => (text += String(chunk)));
        socket.on('close', () => resolve(text));
        socket.on('error', reject);
      });
      const [head = '', body = ''] = raw.split('\r\n\r\n');
      expect(head).toMatch(/^HTTP\/1\.1 400 Bad Request/);
      expect(head).toContain('Content-Type: application/problem+json');
      expect(JSON.parse(body)).toMatchObject({ status: 400, error: 'bad_request' });
    } finally {
      await server.close();
    }
  });
});

describe('the problem body', () => {
  it('never copies the query string into `instance`', async () => {
    const res = await send('/v1/vouchers?beneficiaryRef=patient-reference');
    expect(res.json().instance).toBe('/v1/vouchers');
    expect(res.body).not.toContain('patient-reference');
  });

  it('translates `detail` and `message` but not `title` or `error`', async () => {
    const res = await send('/v1/vouchers/none', 'GET', { 'accept-language': 'sw' });
    expect(res.json()).toMatchObject({
      title: 'Voucher not found',
      detail: 'Cheti haipatikani',
      message: 'Cheti haipatikani',
      error: 'voucher_not_found',
    });
  });

  it('falls back to about:blank and the status phrase for an uncatalogued code', () => {
    expect(errorEnvelope(new ApiError(418, 'teapot', 'I am a teapot')).body).toEqual({
      type: 'about:blank',
      title: "I'm a Teapot",
      status: 418,
      detail: 'I am a teapot',
      error: 'teapot',
      message: 'I am a teapot',
    });
  });

  it('maps a rejection that is not an object to internal_error', () => {
    for (const thrown of [null, undefined, 'text']) {
      expect(errorEnvelope(thrown).body).toMatchObject({ status: 500, error: 'internal_error' });
    }
  });

  it('keeps the status of a slow request and of oversized headers', () => {
    expect(clientErrorResponse({ code: 'ERR_HTTP_REQUEST_TIMEOUT' })).toMatch(/^HTTP\/1\.1 408 /);
    expect(clientErrorResponse({ code: 'HPE_HEADER_OVERFLOW' })).toMatch(/^HTTP\/1\.1 431 /);
  });
});

describe('the error catalogue', () => {
  const codes = Object.keys(PROBLEM_TITLES).sort();

  it('documents every code in docs/errors.md, where `type` points', () => {
    const sections = [...CATALOGUE.matchAll(/^### ([a-z_]+)$/gm)].map((m) => m[1]!);
    expect(sections.sort()).toEqual(codes);
  });

  it('is the list the typed client publishes', () => {
    expect([...API_ERROR_CODES].sort()).toEqual(codes);
  });

  it('covers every code the source sends', () => {
    const sent = new Set<string>();
    for (const entry of readdirSync(SRC, { recursive: true, encoding: 'utf8' })) {
      if (!entry.endsWith('.ts') || entry.startsWith('__tests__')) continue;
      const text = readFileSync(path.join(SRC, entry), 'utf8');
      for (const m of text.matchAll(/new ApiError\(\s*\d+,\s*'([a-z_]+)'/g)) sent.add(m[1]!);
      for (const m of text.matchAll(/\bcode: '([a-z_]+)',\s*message/g)) sent.add(m[1]!);
    }
    expect([...sent].sort()).toEqual(codes);
  });
});
