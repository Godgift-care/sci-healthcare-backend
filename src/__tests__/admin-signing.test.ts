import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import {
  ADMIN_SIGNATURE_HEADER,
  ADMIN_TIMESTAMP_HEADER,
  parseAdminSecrets,
  signAdminRequest,
  verifyAdminRequestSignature,
} from '../lib/admin-signature.js';

const SECRET = 'test-admin-signing-secret-0123456789';
const OTHER_SECRET = 'other-admin-signing-secret-9876543210';
const LAST_LEDGER = 4_465_530;

let app: FastifyInstance;
let clientId = 0;

async function post(
  instance: FastifyInstance,
  url: string,
  options: {
    body?: string;
    secret?: string;
    timestamp?: number;
    headers?: Record<string, string>;
    includeSignature?: boolean;
  } = {},
) {
  const id = ++clientId;
  const body = options.body ?? '{}';
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const headers: Record<string, string> = {
    ...(body === '' ? {} : { 'content-type': 'application/json' }),
    'x-forwarded-for': `10.${(id >>> 16) & 255}.${(id >>> 8) & 255}.${id & 255}`,
    ...(options.headers ?? {}),
  };
  if (options.includeSignature !== false) {
    headers[ADMIN_TIMESTAMP_HEADER] = String(timestamp);
    headers[ADMIN_SIGNATURE_HEADER] = signAdminRequest(body, options.secret ?? SECRET, timestamp);
  }
  const res = await instance.inject({
    method: 'POST',
    url,
    headers,
    payload: body,
  });
  return { status: res.statusCode, body: res.json(), headers: res.headers };
}

async function ensureIndexerState(paused = false): Promise<void> {
  await prisma.indexerState.upsert({
    where: { id: 1 },
    create: { id: 1, lastLedger: LAST_LEDGER, paused },
    update: { lastLedger: LAST_LEDGER, paused },
  });
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

beforeEach(async () => {
  await ensureIndexerState(false);
});

afterEach(async () => {
  await prisma.indexerState.update({ where: { id: 1 }, data: { paused: false } });
});

afterAll(async () => {
  await app.close();
});

describe('admin request signing primitives (#475)', () => {
  it('parses comma-separated secrets, dropping blanks and duplicates', () => {
    expect(parseAdminSecrets('')).toEqual([]);
    expect(parseAdminSecrets(` ${SECRET} , ${SECRET},, ${OTHER_SECRET} `)).toEqual([
      SECRET,
      OTHER_SECRET,
    ]);
  });

  it('rejects a short configured secret', () => {
    expect(() => parseAdminSecrets('too-short')).toThrow(/at least 16 characters/);
  });

  it('verifies a signature over the exact body and timestamp', () => {
    const timestamp = 1_800_000_000;
    const body = '{"reason":"maintenance"}';
    const signature = signAdminRequest(body, SECRET, timestamp);
    expect(signature).toMatch(/^[a-f0-9]{64}$/);
    expect(
      verifyAdminRequestSignature({
        body,
        signature,
        timestamp: String(timestamp),
        secrets: [OTHER_SECRET, SECRET],
        nowSeconds: timestamp,
      }),
    ).toEqual({ ok: true });
    // The `sha256=` prefix and uppercase hex are accepted too.
    expect(
      verifyAdminRequestSignature({
        body,
        signature: `sha256=${signature.toUpperCase()}`,
        timestamp: String(timestamp),
        secrets: [SECRET],
        nowSeconds: timestamp,
      }),
    ).toEqual({ ok: true });
  });

  it('fails when the body, timestamp or secret differs', () => {
    const timestamp = 1_800_000_000;
    const signature = signAdminRequest('{"a":1}', SECRET, timestamp);
    const base = {
      signature,
      timestamp: String(timestamp),
      secrets: [SECRET],
      nowSeconds: timestamp,
    } as const;
    expect(verifyAdminRequestSignature({ ...base, body: '{"a":2}' })).toMatchObject({
      ok: false,
      code: 'admin_signature_invalid',
    });
    expect(
      verifyAdminRequestSignature({ ...base, body: '{"a":1}', secrets: [OTHER_SECRET] }),
    ).toMatchObject({ ok: false, code: 'admin_signature_invalid' });
    expect(
      verifyAdminRequestSignature({ ...base, body: '{"a":1}', timestamp: String(timestamp + 1) }),
    ).toMatchObject({ ok: false, code: 'admin_signature_invalid' });
  });

  it('accepts repeated headers, rejects a non-numeric timestamp and skips empty secrets', () => {
    const timestamp = 1_800_000_000;
    const body = '{"reason":"x"}';
    const signature = signAdminRequest(body, SECRET, timestamp);
    expect(
      verifyAdminRequestSignature({
        body,
        signature: [signature],
        timestamp: [String(timestamp)],
        secrets: ['', SECRET],
        nowSeconds: timestamp,
      }),
    ).toEqual({ ok: true });
    expect(
      verifyAdminRequestSignature({
        body,
        signature,
        timestamp: 'soon',
        secrets: [SECRET],
        nowSeconds: timestamp,
      }),
    ).toMatchObject({ ok: false, code: 'admin_signature_invalid' });
  });

  it('rejects missing headers, malformed values and stale timestamps', () => {
    const timestamp = 1_800_000_000;
    expect(
      verifyAdminRequestSignature({
        body: '{}',
        signature: undefined,
        timestamp: undefined,
        secrets: [SECRET],
        nowSeconds: timestamp,
      }),
    ).toMatchObject({ ok: false, code: 'admin_signature_required' });
    expect(
      verifyAdminRequestSignature({
        body: '{}',
        signature: 'not-hex',
        timestamp: String(timestamp),
        secrets: [SECRET],
        nowSeconds: timestamp,
      }),
    ).toMatchObject({ ok: false, code: 'admin_signature_invalid' });
    const stale = signAdminRequest('{}', SECRET, timestamp);
    expect(
      verifyAdminRequestSignature({
        body: '{}',
        signature: stale,
        timestamp: String(timestamp),
        secrets: [SECRET],
        nowSeconds: timestamp + 301,
      }),
    ).toMatchObject({ ok: false, code: 'admin_signature_invalid' });
  });
});

describe('POST /v1/admin/indexer/* (#475)', () => {
  it('pauses and resumes the indexer when the signature is valid', async () => {
    const pause = await post(app, '/v1/admin/indexer/pause', {
      body: '{"reason":"database maintenance"}',
    });
    expect(pause.status).toBe(200);
    expect(pause.body).toEqual({ paused: true, lastLedger: LAST_LEDGER });
    expect(pause.headers['cache-control']).toBe('no-store');
    expect((await prisma.indexerState.findUnique({ where: { id: 1 } }))?.paused).toBe(true);

    const resume = await post(app, '/v1/admin/indexer/resume', { body: '' });
    expect(resume.status).toBe(200);
    expect(resume.body).toEqual({ paused: false, lastLedger: LAST_LEDGER });
    expect((await prisma.indexerState.findUnique({ where: { id: 1 } }))?.paused).toBe(false);
  });

  it('accepts the legacy unversioned alias with the same signature', async () => {
    const res = await post(app, '/admin/indexer/pause');
    expect(res.status).toBe(200);
    expect(res.body.paused).toBe(true);
    expect(res.headers.deprecation).toBe('true');
  });

  it('accepts a signature made with any configured rotation key', async () => {
    const rotating = await buildApp({
      logger: false,
      adminSigningSecret: `${OTHER_SECRET},${SECRET}`,
    });
    try {
      await rotating.ready();
      const res = await post(rotating, '/v1/admin/indexer/pause', { secret: SECRET });
      expect(res.status).toBe(200);
    } finally {
      await rotating.close();
    }
  });

  it('rejects a missing signature without changing state', async () => {
    const res = await post(app, '/v1/admin/indexer/pause', { includeSignature: false });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('admin_signature_required');
    expect((await prisma.indexerState.findUnique({ where: { id: 1 } }))?.paused).toBe(false);
  });

  it('rejects a tampered body', async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const signature = signAdminRequest('{"reason":"safe"}', SECRET, timestamp);
    const res = await post(app, '/v1/admin/indexer/pause', {
      body: '{"reason":"tampered"}',
      includeSignature: false,
      headers: {
        [ADMIN_TIMESTAMP_HEADER]: String(timestamp),
        [ADMIN_SIGNATURE_HEADER]: signature,
      },
    });
    expect(res.status).toBe(401);
    expect(res.body.error).toBe('admin_signature_invalid');
    expect((await prisma.indexerState.findUnique({ where: { id: 1 } }))?.paused).toBe(false);
  });

  it('rejects a stale timestamp and an unknown key', async () => {
    const stale = await post(app, '/v1/admin/indexer/pause', {
      timestamp: Math.floor(Date.now() / 1000) - 301,
    });
    expect(stale.status).toBe(401);
    expect(stale.body.error).toBe('admin_signature_invalid');

    const wrongKey = await post(app, '/v1/admin/indexer/pause', { secret: OTHER_SECRET });
    expect(wrongKey.status).toBe(401);
    expect(wrongKey.body.error).toBe('admin_signature_invalid');
  });

  it('rejects malformed JSON and invalid body fields after verifying the signature', async () => {
    const badJson = await post(app, '/v1/admin/indexer/pause', { body: '{not json' });
    expect(badJson.status).toBe(400);
    expect(badJson.body.error).toBe('bad_request');

    const badField = await post(app, '/v1/admin/indexer/pause', {
      body: '{"reason":"","extra":true}',
    });
    expect(badField.status).toBe(400);
    expect(badField.body.error).toBe('bad_request');
  });

  it('answers 409 when the indexer state row has not been created yet', async () => {
    await prisma.indexerState.deleteMany();
    try {
      const res = await post(app, '/v1/admin/indexer/pause');
      expect(res.status).toBe(409);
      expect(res.body.error).toBe('indexer_not_initialized');
    } finally {
      await ensureIndexerState(false);
    }
  });

  it('disables the admin surface when no signing secret is configured', async () => {
    const disabled = await buildApp({ logger: false, adminSigningSecret: '' });
    try {
      await disabled.ready();
      const res = await post(disabled, '/v1/admin/indexer/pause');
      expect(res.status).toBe(503);
      expect(res.body.error).toBe('admin_disabled');
      const unsigned = await post(disabled, '/v1/admin/indexer/pause', {
        includeSignature: false,
      });
      expect(unsigned.status).toBe(503);
      expect(unsigned.body.error).toBe('admin_disabled');
    } finally {
      await disabled.close();
    }
  });

  it('accepts a signed request with no body and no content type', async () => {
    const timestamp = Math.floor(Date.now() / 1000);
    const res = await app.inject({
      method: 'POST',
      url: '/v1/admin/indexer/resume',
      headers: {
        'x-forwarded-for': '10.99.99.99',
        [ADMIN_TIMESTAMP_HEADER]: String(timestamp),
        [ADMIN_SIGNATURE_HEADER]: signAdminRequest('', SECRET, timestamp),
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ paused: false, lastLedger: LAST_LEDGER });
  });

  it('answers 405 for a GET on an admin action path', async () => {
    const res = await app.inject({ method: 'GET', url: '/v1/admin/indexer/pause' });
    expect(res.statusCode).toBe(405);
    expect(res.headers.allow).toContain('POST');
  });
});
