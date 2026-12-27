import type { FastifyInstance } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { deprecateOffset } from '../lib/cursor.js';

/**
 * #482 — every list route pages by keyset cursor; `?offset=` is still
 * answered for deployed clients but marked deprecated.
 */

const BASE = Date.UTC(2026, 10, 1);

/** A distinct, valid-looking Stellar address per index. */
function address(i: number): string {
  return `G${String(i).padStart(3, '0')}`.padEnd(56, 'A');
}

let app: FastifyInstance;
let client = 0;

async function get(url: string) {
  const res = await app.inject({
    method: 'GET',
    url,
    headers: { 'x-forwarded-for': `10.252.${(client >>> 8) & 255}.${++client & 255}` },
  });
  return { status: res.statusCode, headers: res.headers, body: res.json() };
}

/** Follows `nextCursor` from `first` to the end, collecting `key` from each page. */
async function pageThrough(first: string, key: string, pick: (row: never) => string) {
  const seen: string[] = [];
  let url: string | null = first;
  let pages = 0;
  while (url) {
    const { status, body, headers } = await get(url);
    expect(status).toBe(200);
    seen.push(...(body[key] as never[]).map(pick));
    pages += 1;
    if (body.nextCursor) {
      // The Link header and the body agree on where the next page is.
      expect(String(headers.link)).toContain(`cursor=${body.nextCursor}`);
      const nextUrl = new URL(first, 'http://localhost');
      nextUrl.searchParams.set('cursor', body.nextCursor);
      url = `${nextUrl.pathname}${nextUrl.search}`;
    } else {
      expect(headers.link).toBeUndefined();
      url = null;
    }
    expect(pages).toBeLessThan(50);
  }
  return { seen, pages };
}

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await prisma.attester.deleteMany();
  await prisma.sponsor.deleteMany();
  await app.close();
  await prisma.$disconnect();
});

describe('GET /attesters by cursor', () => {
  // Seven active and five removed, with two pairs sharing an addedAt so the
  // address tie-break is exercised, and the active/removed boundary falling
  // inside a page.
  const rows = Array.from({ length: 12 }, (_, i) => ({
    address: address(i),
    active: i < 7,
    addedAt: new Date(BASE + Math.floor(i / 2) * 60_000),
    removedAt: i < 7 ? null : new Date(BASE + 86_400_000),
  }));

  /** The order the route promises: active first, newest first, address last. */
  const expected = (filter: (r: (typeof rows)[number]) => boolean) =>
    rows
      .filter(filter)
      .sort(
        (a, b) =>
          Number(b.active) - Number(a.active) ||
          b.addedAt.getTime() - a.addedAt.getTime() ||
          (a.address < b.address ? 1 : -1),
      )
      .map((r) => r.address);

  beforeEach(async () => {
    await prisma.attester.deleteMany();
    await prisma.attester.createMany({ data: rows });
  });

  it('walks every attester exactly once, across the active/removed boundary', async () => {
    const { seen, pages } = await pageThrough(
      '/v1/attesters?all=true&limit=5',
      'attesters',
      (a: { address: string }) => a.address,
    );
    expect(seen).toEqual(expected(() => true));
    expect(pages).toBe(3);
  });

  it('pages only the active roster by default', async () => {
    const { seen } = await pageThrough(
      '/v1/attesters?limit=3',
      'attesters',
      (a: { address: string }) => a.address,
    );
    expect(seen).toEqual(expected((r) => r.active));
  });

  it('omits total on a cursor page, as every keyset page does', async () => {
    const first = await get('/v1/attesters?limit=2');
    expect(first.body.total).toBe(7);
    const next = await get(`/v1/attesters?limit=2&cursor=${first.body.nextCursor}`);
    expect(next.body.total).toBeUndefined();
    expect(next.body.offset).toBeUndefined();
    expect(next.body.limit).toBe(2);
  });

  it('does not skip a row inserted ahead of the reader', async () => {
    const first = await get('/v1/attesters?all=true&limit=4');
    // Newest of all: offset paging would shift every later row by one.
    await prisma.attester.create({
      data: { address: address(99), active: true, addedAt: new Date(BASE + 3_600_000) },
    });
    const rest = await pageThrough(
      `/v1/attesters?all=true&limit=4&cursor=${first.body.nextCursor}`,
      'attesters',
      (a: { address: string }) => a.address,
    );
    const firstPage = first.body.attesters.map((a: { address: string }) => a.address);
    expect([...firstPage, ...rest.seen]).toEqual(expected(() => true));
  });

  it('answers 400 invalid_cursor for a cursor it did not issue', async () => {
    for (const cursor of ['garbage', Buffer.from('{"active":"yes"}').toString('base64url')]) {
      const { status, body } = await get(`/v1/attesters?cursor=${cursor}`);
      expect(status).toBe(400);
      expect(body.error).toBe('invalid_cursor');
    }
  });

  it('still answers offset paging, with nextCursor to move off it', async () => {
    const { status, body, headers } = await get('/v1/attesters?all=true&limit=5&offset=5');
    expect(status).toBe(200);
    expect(body).toMatchObject({ total: 12, limit: 5, offset: 5 });
    expect(body.attesters.map((a: { address: string }) => a.address)).toEqual(
      expected(() => true).slice(5, 10),
    );
    expect(body.nextCursor).toEqual(expect.any(String));
    expect(headers.deprecation).toBe('true');
  });
});

describe('offset deprecation across the list routes', () => {
  beforeAll(async () => {
    await prisma.sponsor.deleteMany();
    await prisma.sponsor.createMany({
      data: [0, 1, 2].map((i) => ({
        address: address(200 + i),
        firstSeenAt: new Date(BASE + i * 1000),
      })),
    });
  });

  const routes = [
    '/v1/attesters',
    '/v1/providers',
    '/v1/receipts?provider=GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45',
    '/v1/sponsors',
    '/v1/vouchers?status=Funded',
  ];

  for (const route of routes) {
    it(`${route}: Deprecation only when offset is asked for`, async () => {
      const sep = route.includes('?') ? '&' : '?';
      const withOffset = await get(`${route}${sep}offset=0`);
      expect(withOffset.status).toBe(200);
      expect(withOffset.headers.deprecation).toBe('true');

      const plain = await get(route);
      expect(plain.status).toBe(200);
      expect(plain.headers.deprecation).toBeUndefined();
    });
  }

  it('/v1/sponsors: sends the rel="next" link on every page that has one', async () => {
    const first = await get('/v1/sponsors?limit=2');
    expect(first.body.nextCursor).toEqual(expect.any(String));
    expect(String(first.headers.link)).toContain('rel="next"');

    const { seen } = await pageThrough(
      '/v1/sponsors?limit=1',
      'sponsors',
      (s: { address: string }) => s.address,
    );
    expect(seen).toEqual([address(202), address(201), address(200)]);
  });
});

describe('deprecateOffset', () => {
  const capture = () => {
    const headers: Record<string, string> = {};
    return {
      headers,
      reply: {
        header(name: string, value: string) {
          headers[name] = value;
          return this;
        },
      } as never,
    };
  };

  it('flags a request that names offset, even offset=0', () => {
    const { headers, reply } = capture();
    deprecateOffset({ offset: '0' }, reply);
    expect(headers).toEqual({ deprecation: 'true' });
  });

  it('leaves a request that never mentioned it alone', () => {
    for (const query of [{}, { limit: '5' }, null, undefined, 'offset=1']) {
      const { headers, reply } = capture();
      deprecateOffset(query, reply);
      expect(headers).toEqual({});
    }
  });
});
