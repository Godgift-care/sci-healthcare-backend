import { Keypair } from '@stellar/stellar-sdk';
import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { encodeCursor, encodeSortCursor } from '../lib/cursor.js';

/**
 * GET /vouchers filters by attester (#232), by dispute outcome and reason
 * (#233), and the incremental-sync walk on vouchers and providers (#234).
 *
 * Every address is a real strkey, so the checksum validation the attester
 * filter shares with `funder` and `provider` accepts it. The rows are scoped
 * to a funder and a clinic no other suite uses, so a filter that is only
 * asserted together with `funder` cannot be confused by another file's data.
 */

const FUNDER = Keypair.random().publicKey();
const CLINIC = Keypair.random().publicKey();
const ATTESTER = Keypair.random().publicKey();
const OTHER_ATTESTER = Keypair.random().publicKey();
const REF = 'b'.repeat(64);
const BASE = Date.UTC(2026, 5, 1, 12, 0, 0);
const MINUTE = 60_000;

let app: FastifyInstance;
let request = 0;

async function get(url: string) {
  request += 1;
  const res = await app.inject({
    method: 'GET',
    url,
    headers: { 'x-forwarded-for': `10.77.${(request >>> 8) & 255}.${request & 255}` },
  });
  return { status: res.statusCode, body: res.json(), headers: res.headers };
}

const ids = (body: { vouchers: { id: string }[] }) => body.vouchers.map((v) => v.id).sort();

async function seed(): Promise<void> {
  await prisma.provider.create({
    data: {
      address: CLINIC,
      name: 'Filter Test Clinic',
      country: 'KE',
      status: 'Active',
      registeredAt: new Date(BASE),
      updatedAt: new Date(BASE),
    },
  });
  const base = {
    funder: FUNDER,
    beneficiaryRef: REF,
    providerAddress: CLINIC,
    serviceCode: 1,
    amount: '1000',
    expiresAt: new Date(BASE + 30 * 24 * 60 * MINUTE),
  };
  await prisma.voucher.createMany({
    data: [
      // Attested by ATTESTER, never disputed.
      {
        ...base,
        id: 'vf-1',
        status: 'Attested',
        createdAt: new Date(BASE),
        attestedBy: ATTESTER,
        updatedAt: new Date(BASE + 1 * MINUTE),
      },
      // Attested by ATTESTER, disputed for reason 2 and resolved for the funder.
      {
        ...base,
        id: 'vf-2',
        status: 'Refunded',
        createdAt: new Date(BASE + 1 * MINUTE),
        attestedBy: ATTESTER,
        disputeReason: 2,
        disputeOutcome: 'Funder',
        updatedAt: new Date(BASE + 2 * MINUTE),
      },
      // Attested by another attester, disputed for reason 2, clinic paid.
      {
        ...base,
        id: 'vf-3',
        status: 'Settled',
        createdAt: new Date(BASE + 2 * MINUTE),
        attestedBy: OTHER_ATTESTER,
        disputeReason: 2,
        disputeOutcome: 'Provider',
        updatedAt: new Date(BASE + 2 * MINUTE),
      },
      // Disputed for reason 5, resolved for the funder.
      {
        ...base,
        id: 'vf-4',
        status: 'Refunded',
        createdAt: new Date(BASE + 3 * MINUTE),
        attestedBy: OTHER_ATTESTER,
        disputeReason: 5,
        disputeOutcome: 'Funder',
        updatedAt: new Date(BASE + 3 * MINUTE),
      },
      // Disputed and still open: a reason, no outcome yet.
      {
        ...base,
        id: 'vf-5',
        status: 'Disputed',
        createdAt: new Date(BASE + 4 * MINUTE),
        disputeReason: 2,
        updatedAt: new Date(BASE + 2 * MINUTE),
      },
    ],
  });
}

async function clear(): Promise<void> {
  await prisma.voucher.deleteMany({ where: { funder: FUNDER } });
  await prisma.provider.deleteMany({ where: { address: CLINIC } });
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await clear();
  await app.close();
});

beforeEach(async () => {
  await clear();
  await seed();
});

describe('GET /vouchers?attester= (#232)', () => {
  it('returns only the vouchers that attester signed off', async () => {
    const { status, body } = await get(`/vouchers?attester=${ATTESTER}`);
    expect(status).toBe(200);
    expect(ids(body)).toEqual(['vf-1', 'vf-2']);
    expect(body.vouchers.every((v: { attestedBy: string }) => v.attestedBy === ATTESTER)).toBe(
      true,
    );
  });

  it('is a filter on its own, and combines with the others', async () => {
    expect(ids((await get(`/vouchers?attester=${OTHER_ATTESTER}`)).body)).toEqual(['vf-3', 'vf-4']);
    const combined = await get(`/vouchers?attester=${ATTESTER}&status=Refunded`);
    expect(ids(combined.body)).toEqual(['vf-2']);
  });

  it('returns an empty page for an attester with no vouchers', async () => {
    const { status, body } = await get(`/vouchers?attester=${Keypair.random().publicKey()}`);
    expect(status).toBe(200);
    expect(body.vouchers).toEqual([]);
  });

  it('rejects an address that is not a valid Stellar account with 400', async () => {
    // Right length and prefix, broken checksum.
    const bad = `${ATTESTER.slice(0, 55)}${ATTESTER.endsWith('A') ? 'B' : 'A'}`;
    for (const value of ['not-an-address', bad, 'G'.repeat(56)]) {
      const { status, body } = await get(`/vouchers?attester=${value}`);
      expect(status, value).toBe(400);
      expect(body.error).toBe('invalid_query');
    }
  });
});

describe('GET /vouchers?disputeOutcome=&disputeReason= (#233)', () => {
  it('filters by dispute outcome alone', async () => {
    const funder = await get(`/vouchers?disputeOutcome=Funder&funder=${FUNDER}`);
    expect(ids(funder.body)).toEqual(['vf-2', 'vf-4']);
    const provider = await get(`/vouchers?disputeOutcome=Provider&funder=${FUNDER}`);
    expect(ids(provider.body)).toEqual(['vf-3']);
  });

  it('is accepted as the only filter', async () => {
    const { status, body } = await get('/vouchers?disputeOutcome=Provider&limit=100');
    expect(status).toBe(200);
    expect(body.vouchers.map((v: { id: string }) => v.id)).toContain('vf-3');
    const reason = await get('/vouchers?disputeReason=5&limit=100');
    expect(reason.status).toBe(200);
    expect(reason.body.vouchers.map((v: { id: string }) => v.id)).toContain('vf-4');
  });

  it('filters by dispute reason alone, open disputes included', async () => {
    const { body } = await get(`/vouchers?disputeReason=2&funder=${FUNDER}`);
    expect(ids(body)).toEqual(['vf-2', 'vf-3', 'vf-5']);
  });

  it('combines outcome and reason', async () => {
    const both = await get(`/vouchers?disputeOutcome=Funder&disputeReason=2&funder=${FUNDER}`);
    expect(ids(both.body)).toEqual(['vf-2']);
    const none = await get(`/vouchers?disputeOutcome=Provider&disputeReason=5&funder=${FUNDER}`);
    expect(none.body.vouchers).toEqual([]);
  });

  it('combines with the attester filter', async () => {
    const { body } = await get(`/vouchers?attester=${OTHER_ATTESTER}&disputeOutcome=Funder`);
    expect(ids(body)).toEqual(['vf-4']);
  });

  it('rejects an unknown outcome with 400', async () => {
    for (const value of ['Clinic', 'funder', 'PROVIDER', '']) {
      const { status, body } = await get(`/vouchers?disputeOutcome=${value}&funder=${FUNDER}`);
      expect(status, value).toBe(400);
      expect(body.error).toBe('invalid_query');
    }
  });

  it('rejects a reason that is not a non-negative integer with 400', async () => {
    for (const value of ['abc', '-1', '1.5', '4294967296']) {
      const { status } = await get(`/vouchers?disputeReason=${value}&funder=${FUNDER}`);
      expect(status, value).toBe(400);
    }
  });
});

describe('GET /vouchers?updatedSince=&sort=updated (#234)', () => {
  const since = (ms: number) => encodeURIComponent(new Date(ms).toISOString());

  it('returns only rows written at or after updatedSince, inclusive', async () => {
    const { status, body } = await get(
      `/vouchers?funder=${FUNDER}&updatedSince=${since(BASE + 2 * MINUTE)}`,
    );
    expect(status).toBe(200);
    expect(ids(body)).toEqual(['vf-2', 'vf-3', 'vf-4', 'vf-5']);
  });

  it('is accepted as the only filter', async () => {
    const { status } = await get(`/vouchers?updatedSince=${since(BASE)}&limit=1`);
    expect(status).toBe(200);
  });

  it('carries updatedAt on each voucher', async () => {
    const { body } = await get(`/vouchers?funder=${FUNDER}&sort=updated`);
    const first = body.vouchers[0];
    expect(first.id).toBe('vf-1');
    expect(first.updatedAt).toBe(new Date(BASE + MINUTE).toISOString());
  });

  it('sorts oldest change first by default, tie-broken by id', async () => {
    const { body } = await get(`/vouchers?funder=${FUNDER}&sort=updated`);
    expect(body.vouchers.map((v: { id: string }) => v.id)).toEqual([
      'vf-1',
      'vf-2',
      'vf-3',
      'vf-5',
      'vf-4',
    ]);
  });

  it('reverses with order=desc', async () => {
    const { body } = await get(`/vouchers?funder=${FUNDER}&sort=updated&order=desc`);
    expect(body.vouchers.map((v: { id: string }) => v.id)).toEqual([
      'vf-4',
      'vf-5',
      'vf-3',
      'vf-2',
      'vf-1',
    ]);
  });

  it('pages through a timestamp tie with the cursor, without skipping or repeating', async () => {
    for (const order of ['asc', 'desc'] as const) {
      const seen: string[] = [];
      let cursor: string | null | undefined;
      let pages = 0;
      do {
        const url =
          `/vouchers?funder=${FUNDER}&sort=updated&order=${order}&limit=2` +
          (cursor ? `&cursor=${cursor}` : '');
        const { status, body, headers } = await get(url);
        expect(status).toBe(200);
        seen.push(...body.vouchers.map((v: { id: string }) => v.id));
        cursor = body.nextCursor;
        if (cursor) expect(headers.link).toContain('rel="next"');
        pages += 1;
      } while (cursor && pages < 10);
      const expected = ['vf-1', 'vf-2', 'vf-3', 'vf-5', 'vf-4'];
      expect(seen, order).toEqual(order === 'asc' ? expected : [...expected].reverse());
    }
  });

  it('counts the filtered rows and pages by offset', async () => {
    const first = await get(`/vouchers?funder=${FUNDER}&sort=updated&limit=2&count=true`);
    expect(first.body).toMatchObject({ total: 5, offset: 0, limit: 2 });
    const second = await get(`/vouchers?funder=${FUNDER}&sort=updated&limit=2&offset=2`);
    expect(second.body.vouchers.map((v: { id: string }) => v.id)).toEqual(['vf-3', 'vf-5']);
    const keyset = await get(
      `/vouchers?funder=${FUNDER}&sort=updated&limit=2&count=true&cursor=${first.body.nextCursor}`,
    );
    expect(keyset.body.total).toBe(5);
    expect(keyset.body.offset).toBeUndefined();
  });

  it('honours ?fields= on the sync walk', async () => {
    const { body } = await get(`/vouchers?funder=${FUNDER}&sort=updated&fields=id,updatedAt`);
    expect(Object.keys(body.vouchers[0]).sort()).toEqual(['id', 'updatedAt']);
  });

  it('rejects a cursor from another sort or direction, or a malformed one, with 400', async () => {
    const createdCursor = encodeCursor(new Date(BASE), 'vf-1');
    const descCursor = encodeSortCursor(new Date(BASE), 'vf-1', 'updated', 'desc');
    const otherSort = encodeSortCursor(new Date(BASE), 'vf-1', 'registered', 'asc');
    const badDate = encodeSortCursor('not-a-date', 'vf-1', 'updated', 'asc');
    for (const cursor of [createdCursor, descCursor, otherSort, badDate, 'garbage']) {
      const { status, body } = await get(
        `/vouchers?funder=${FUNDER}&sort=updated&cursor=${cursor}`,
      );
      expect(status).toBe(400);
      expect(body.error).toBe('invalid_cursor');
    }
  });

  it('rejects an updatedSince that is not ISO 8601 with 400', async () => {
    for (const value of ['yesterday', '2026-13-01', '1700000000']) {
      const { status } = await get(`/vouchers?funder=${FUNDER}&updatedSince=${value}`);
      expect(status, value).toBe(400);
    }
  });
});

describe('GET /providers?updatedSince=&sort=updated (#234)', () => {
  const PREFIX = 'GSYNCPROV';
  const address = (n: number) => `${PREFIX}${String(n).padStart(4, '0')}`;

  beforeEach(async () => {
    await prisma.provider.deleteMany({ where: { address: { startsWith: PREFIX } } });
    await prisma.provider.createMany({
      data: [0, 1, 2, 3].map((n) => ({
        address: address(n),
        name: `Syncprov ${n}`,
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(BASE),
        // Clinics 1 and 2 share a timestamp.
        updatedAt: new Date(BASE + [0, 1, 1, 2][n]! * MINUTE),
      })),
    });
  });

  afterAll(async () => {
    await prisma.provider.deleteMany({ where: { address: { startsWith: PREFIX } } });
  });

  it('filters by updatedSince, inclusive, and carries updatedAt', async () => {
    const since = encodeURIComponent(new Date(BASE + MINUTE).toISOString());
    const { status, body } = await get(`/providers?q=Syncprov&updatedSince=${since}`);
    expect(status).toBe(200);
    const listed = body.providers.map((p: { address: string }) => p.address).sort();
    expect(listed).toEqual([address(1), address(2), address(3)]);
    expect(body.providers[0].updatedAt).toEqual(expect.any(String));
  });

  it('sorts oldest change first by default and pages the tie by cursor', async () => {
    const seen: string[] = [];
    let cursor: string | null | undefined;
    let pages = 0;
    do {
      const url = `/providers?q=Syncprov&sort=updated&limit=1${cursor ? `&cursor=${cursor}` : ''}`;
      const { status, body } = await get(url);
      expect(status).toBe(200);
      seen.push(...body.providers.map((p: { address: string }) => p.address));
      cursor = body.nextCursor;
      pages += 1;
    } while (cursor && pages < 10);
    expect(seen).toEqual([address(0), address(1), address(2), address(3)]);
  });

  it('rejects a cursor issued for another sort', async () => {
    const first = await get('/providers?q=Syncprov&sort=registered&limit=1');
    const { status } = await get(
      `/providers?q=Syncprov&sort=updated&limit=1&cursor=${first.body.nextCursor}`,
    );
    expect(status).toBe(400);
  });

  it('rejects an updatedSince that is not ISO 8601 with 400', async () => {
    expect((await get('/providers?updatedSince=last-week')).status).toBe(400);
  });
});
