import QRCode from 'qrcode';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { voucherClaimUrl } from '../lib/voucher-qr.js';

const CLINIC = 'GQRCLINIC'.padEnd(56, 'Q');
const FUNDER = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
const REF = '72676a6f4fff92b09ab1c6368672b05112062f683014d07c9518d4141d094745';
const VOUCHER_ID = 'qr-fixture-1';
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const QR_OPTIONS = { errorCorrectionLevel: 'M', margin: 2, width: 512 } as const;

let app: FastifyInstance;
let testClientId = 0;

function nextTestClientIp(): string {
  const id = ++testClientId;
  return `10.44.${(id >>> 8) & 255}.${id & 255}`;
}

async function get(url: string) {
  return app.inject({
    method: 'GET',
    url,
    headers: { 'x-forwarded-for': nextTestClientIp() },
  });
}

async function cleanFixture() {
  await prisma.voucher.deleteMany({ where: { id: VOUCHER_ID } });
  await prisma.provider.deleteMany({ where: { address: CLINIC } });
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

beforeEach(async () => {
  await cleanFixture();
  await prisma.provider.create({
    data: {
      address: CLINIC,
      name: 'QR Test Clinic',
      country: 'NG',
      status: 'Active',
      registeredAt: new Date('2026-09-01T00:00:00.000Z'),
    },
  });
  await prisma.voucher.create({
    data: {
      id: VOUCHER_ID,
      funder: FUNDER,
      beneficiaryRef: REF,
      providerAddress: CLINIC,
      serviceCode: 101,
      amount: '30000000',
      status: 'Funded',
      createdAt: new Date('2026-10-01T00:00:00.000Z'),
      expiresAt: new Date('2026-12-01T00:00:00.000Z'),
    },
  });
});

afterAll(async () => {
  await cleanFixture();
  await app.close();
});

describe('voucher claim URL (#478)', () => {
  it('builds the public claim URL and escapes the voucher id', () => {
    expect(voucherClaimUrl('42', 'https://app.sci-healthcare.example/claim')).toBe(
      'https://app.sci-healthcare.example/claim/42',
    );
    expect(voucherClaimUrl('a/b c', 'https://app.sci-healthcare.example/claim///')).toBe(
      'https://app.sci-healthcare.example/claim/a%2Fb%20c',
    );
  });
});

describe('GET /vouchers/:id/qr (#478)', () => {
  it('returns an SVG QR code by default that encodes the voucher claim URL', async () => {
    const res = await get(`/v1/vouchers/${VOUCHER_ID}/qr`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/svg+xml; charset=utf-8');
    expect(res.headers['content-disposition']).toBe(`inline; filename="voucher-${VOUCHER_ID}.svg"`);
    expect(res.headers['cache-control']).toBe('public, max-age=5, stale-while-revalidate=30');

    const expected = await QRCode.toString(voucherClaimUrl(VOUCHER_ID), {
      type: 'svg',
      ...QR_OPTIONS,
    });
    expect(res.body).toBe(expected);
    expect(res.body).toContain('<svg');
  });

  it('returns a PNG QR code when ?format=png is requested', async () => {
    const res = await get(`/v1/vouchers/${VOUCHER_ID}/qr?format=png`);
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toBe('image/png');
    expect(res.headers['content-disposition']).toBe(`inline; filename="voucher-${VOUCHER_ID}.png"`);
    expect(res.rawPayload.subarray(0, 8)).toEqual(PNG_MAGIC);

    const expected = await QRCode.toBuffer(voucherClaimUrl(VOUCHER_ID), {
      type: 'png',
      ...QR_OPTIONS,
    });
    expect(res.rawPayload.equals(expected)).toBe(true);
  });

  it('accepts the explicit svg format', async () => {
    const implicit = await get(`/v1/vouchers/${VOUCHER_ID}/qr`);
    const explicit = await get(`/v1/vouchers/${VOUCHER_ID}/qr?format=svg`);
    expect(explicit.statusCode).toBe(200);
    expect(explicit.body).toBe(implicit.body);
  });

  it('serves the same QR code on the legacy alias with deprecation headers', async () => {
    const canonical = await get(`/v1/vouchers/${VOUCHER_ID}/qr`);
    const alias = await get(`/vouchers/${VOUCHER_ID}/qr`);
    expect(alias.statusCode).toBe(200);
    expect(alias.headers.deprecation).toBe('true');
    expect(alias.headers.link).toBe(`</v1/vouchers/${VOUCHER_ID}/qr>; rel="successor-version"`);
    expect(alias.body).toBe(canonical.body);
  });

  it('encodes different claim URLs for different voucher ids', async () => {
    const otherId = 'qr-fixture-2';
    await prisma.voucher.create({
      data: {
        id: otherId,
        funder: FUNDER,
        beneficiaryRef: REF,
        providerAddress: CLINIC,
        serviceCode: 101,
        amount: '20000000',
        status: 'Funded',
        createdAt: new Date('2026-10-02T00:00:00.000Z'),
        expiresAt: new Date('2026-12-02T00:00:00.000Z'),
      },
    });
    try {
      const first = await get(`/v1/vouchers/${VOUCHER_ID}/qr`);
      const second = await get(`/v1/vouchers/${otherId}/qr`);
      expect(second.statusCode).toBe(200);
      expect(second.body).not.toBe(first.body);
    } finally {
      await prisma.voucher.deleteMany({ where: { id: otherId } });
    }
  });

  it('rejects an unsupported format with invalid_query', async () => {
    const res = await get(`/v1/vouchers/${VOUCHER_ID}/qr?format=gif`);
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({
      error: 'invalid_query',
      message: 'Invalid query parameters',
    });
    expect(res.json().details).toBeDefined();
  });

  it('returns voucher_not_found for an unknown voucher', async () => {
    const res = await get('/v1/vouchers/does-not-exist/qr');
    expect(res.statusCode).toBe(404);
    expect(res.json()).toMatchObject({
      error: 'voucher_not_found',
      message: 'Voucher not found',
      detail: 'Voucher not found',
      status: 404,
      title: 'Voucher not found',
      instance: '/v1/vouchers/does-not-exist/qr',
    });
  });
});
