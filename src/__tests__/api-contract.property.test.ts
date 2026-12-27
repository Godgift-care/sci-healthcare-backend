import type { FastifyInstance } from 'fastify';
import fc from 'fast-check';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';

const PROPERTY_FUNDER = 'GBBWALOPPNFWQUPJR3PQU6VL5JHXOJXJAN7KAAKYOSLT5RUTFXJ3BB6Q';
const PROPERTY_PROVIDER = 'GBLQ2O5YHO55OU7NI47B6AV3QJDDZHCJX3XXQ2QAUVSZ4OKDC2ZSRP7K';
const PROPERTY_REF = 'a'.repeat(64);
const BASE_TIME = Date.UTC(2026, 0, 1, 12, 0, 0);
// The suite shares one SQLite database, so small voucher ids collide with the
// rows other files create (`amount-numeric.test.ts` uses id `1`). Mint this
// file's ids in a private high band — above every small id, below the 9e12
// seed space the schema reserves — so `createMany` never hits another file's
// row. The funder-scoped cleanup above still removes only this file's rows.
const PROPERTY_ID_BASE = 8_800_000_000_001;
const propertyVoucherId = (index: number): string => String(PROPERTY_ID_BASE + index);

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ logger: false });
  await app.ready();
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  // The properties create vouchers 1 to 16, so a row another file left behind
  // under one of those ids would collide, depending on the order files run in.
  await prisma.receipt.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.provider.upsert({
    where: { address: PROPERTY_PROVIDER },
    create: {
      address: PROPERTY_PROVIDER,
      name: 'Property Test Clinic',
      country: 'NG',
      status: 'Active',
      registeredAt: new Date(BASE_TIME),
    },
    update: {},
  });
});

afterEach(async () => {
  await prisma.voucher.deleteMany({ where: { funder: PROPERTY_FUNDER } });
  await prisma.provider.deleteMany({ where: { address: PROPERTY_PROVIDER } });
});

function queryString(entries: ReadonlyArray<readonly [string, string]>): string {
  const params = new URLSearchParams();
  for (const [key, value] of entries) params.append(key, value);
  return params.toString();
}

describe('cursor pagination properties (#146)', () => {
  it('returns every voucher exactly once when timestamps tie', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 4 }), { minLength: 1, maxLength: 16 }),
        fc.integer({ min: 1, max: 7 }),
        async (timestampBuckets, limit) => {
          // The ids are small integers, so a voucher another file left behind
          // can hold one of them: clear those as well as this file's own rows.
          const ids = timestampBuckets.map((_, index) => String(index + 1));
          await prisma.voucher.deleteMany({
            where: { OR: [{ funder: PROPERTY_FUNDER }, { id: { in: ids } }] },
          });
          await prisma.voucher.createMany({
            data: timestampBuckets.map((bucket, index) => {
              const id = propertyVoucherId(index);
              return {
                id,
                seq: BigInt(id),
                funder: PROPERTY_FUNDER,
                beneficiaryRef: PROPERTY_REF,
                providerAddress: PROPERTY_PROVIDER,
                serviceCode: 1,
                amount: '1',
                status: 'Funded',
                createdAt: new Date(BASE_TIME - bucket * 1000),
                expiresAt: new Date(BASE_TIME + 86_400_000),
              };
            }),
          });

          const expected = timestampBuckets
            .map((bucket, index) => ({
              id: propertyVoucherId(index),
              createdAt: BASE_TIME - bucket * 1000,
            }))
            .sort((a, b) => b.createdAt - a.createdAt || Number(BigInt(b.id) - BigInt(a.id)))
            .map(({ id }) => id);

          const seen: string[] = [];
          let cursor: string | null | undefined;
          let page = 0;
          do {
            const params = new URLSearchParams({ funder: PROPERTY_FUNDER, limit: String(limit) });
            if (cursor) params.set('cursor', cursor);
            const response = await app.inject({
              method: 'GET',
              url: `/vouchers?${params}`,
              headers: { 'x-forwarded-for': `10.0.${page}.1` },
            });
            expect(response.statusCode).toBe(200);
            const body = response.json() as {
              nextCursor?: string | null;
              vouchers: { id: string }[];
            };
            seen.push(...body.vouchers.map((voucher) => voucher.id));
            cursor = body.nextCursor;
            page += 1;
            expect(page).toBeLessThanOrEqual(expected.length + 1);
          } while (cursor);

          expect(seen).toEqual(expected);
          expect(new Set(seen).size).toBe(expected.length);
        },
      ),
      { numRuns: 30 },
    );
  }, 30_000);
});

describe('incremental sync cursor properties (#234)', () => {
  const SYNC_PREFIX = 'GSYNCPROP';

  afterEach(async () => {
    await prisma.provider.deleteMany({ where: { address: { startsWith: SYNC_PREFIX } } });
  });

  it('pages every voucher exactly once by updatedAt when many rows share one', async () => {
    await fc.assert(
      fc.asyncProperty(
        // Few buckets for many rows: most pages straddle a tie.
        fc.array(fc.integer({ min: 0, max: 3 }), { minLength: 1, maxLength: 16 }),
        fc.integer({ min: 1, max: 5 }),
        fc.constantFrom('asc' as const, 'desc' as const),
        fc.integer({ min: 0, max: 3 }),
        async (buckets, limit, order, sinceBucket) => {
          await prisma.voucher.deleteMany({ where: { funder: PROPERTY_FUNDER } });
          await prisma.voucher.createMany({
            data: buckets.map((bucket, index) => ({
              id: `sync-${String(index).padStart(2, '0')}`,
              funder: PROPERTY_FUNDER,
              beneficiaryRef: PROPERTY_REF,
              providerAddress: PROPERTY_PROVIDER,
              serviceCode: 1,
              amount: '1',
              status: 'Funded',
              createdAt: new Date(BASE_TIME),
              expiresAt: new Date(BASE_TIME + 86_400_000),
              updatedAt: new Date(BASE_TIME + bucket * 1000),
            })),
          });

          const expected = buckets
            .map((bucket, index) => ({ id: `sync-${String(index).padStart(2, '0')}`, bucket }))
            .filter((row) => row.bucket >= sinceBucket)
            .sort((a, b) => a.bucket - b.bucket || a.id.localeCompare(b.id))
            .map((row) => row.id);
          if (order === 'desc') expected.reverse();

          const seen: string[] = [];
          let cursor: string | null | undefined;
          let page = 0;
          do {
            const params = new URLSearchParams({
              funder: PROPERTY_FUNDER,
              sort: 'updated',
              order,
              limit: String(limit),
              updatedSince: new Date(BASE_TIME + sinceBucket * 1000).toISOString(),
            });
            if (cursor) params.set('cursor', cursor);
            const response = await app.inject({
              method: 'GET',
              url: `/vouchers?${params}`,
              headers: { 'x-forwarded-for': `10.4.${page}.1` },
            });
            expect(response.statusCode).toBe(200);
            const body = response.json() as {
              nextCursor?: string | null;
              vouchers: { id: string }[];
            };
            seen.push(...body.vouchers.map((voucher) => voucher.id));
            cursor = body.nextCursor;
            page += 1;
            expect(page).toBeLessThanOrEqual(buckets.length + 1);
          } while (cursor);

          expect(seen).toEqual(expected);
          expect(new Set(seen).size).toBe(seen.length);
        },
      ),
      { numRuns: 30 },
    );
  }, 30_000);

  it('pages every clinic exactly once by updatedAt when many rows share one', async () => {
    let request = 0;
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 0, max: 2 }), { minLength: 1, maxLength: 8 }),
        fc.integer({ min: 1, max: 3 }),
        fc.constantFrom('asc' as const, 'desc' as const),
        async (buckets, limit, order) => {
          await prisma.provider.deleteMany({ where: { address: { startsWith: SYNC_PREFIX } } });
          const rows = buckets.map((bucket, index) => ({
            address: `${SYNC_PREFIX}${String(index).padStart(4, '0')}`,
            bucket,
          }));
          await prisma.provider.createMany({
            data: rows.map((row) => ({
              address: row.address,
              name: `Syncprop ${row.address}`,
              country: 'NG',
              status: 'Active',
              registeredAt: new Date(BASE_TIME),
              updatedAt: new Date(BASE_TIME + row.bucket * 1000),
            })),
          });
          const expected = [...rows]
            .sort((a, b) => a.bucket - b.bucket || a.address.localeCompare(b.address))
            .map((row) => row.address);
          if (order === 'desc') expected.reverse();

          const seen: string[] = [];
          let cursor: string | null | undefined;
          let page = 0;
          do {
            const params = new URLSearchParams({
              q: 'Syncprop',
              sort: 'updated',
              order,
              limit: String(limit),
            });
            if (cursor) params.set('cursor', cursor);
            request += 1;
            const response = await app.inject({
              method: 'GET',
              url: `/providers?${params}`,
              headers: { 'x-forwarded-for': `10.3.${(request >>> 8) & 255}.${request & 255}` },
            });
            expect(response.statusCode).toBe(200);
            const body = response.json() as {
              nextCursor?: string | null;
              providers: { address: string }[];
            };
            seen.push(...body.providers.map((provider) => provider.address));
            cursor = body.nextCursor;
            page += 1;
            expect(page).toBeLessThanOrEqual(rows.length + 1);
          } while (cursor);

          expect(seen).toEqual(expected);
        },
      ),
      { numRuns: 12 },
    );
  }, 30_000);
});

describe('voucher serviceCode filter properties (#231)', () => {
  it('returns only matching codes exactly once across cursor pages', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.constantFrom(101, 202, 303), { minLength: 1, maxLength: 12 }),
        fc.integer({ min: 1, max: 4 }),
        async (codes, limit) => {
          await prisma.voucher.deleteMany({ where: { funder: PROPERTY_FUNDER } });
          await prisma.voucher.createMany({
            data: codes.map((code, index) => {
              const id = propertyVoucherId(index);
              return {
                id,
                seq: BigInt(id),
                funder: PROPERTY_FUNDER,
                beneficiaryRef: PROPERTY_REF,
                providerAddress: PROPERTY_PROVIDER,
                serviceCode: code,
                amount: '1',
                status: 'Funded',
                createdAt: new Date(BASE_TIME - (index % 3) * 1000),
                expiresAt: new Date(BASE_TIME + 86_400_000),
              };
            }),
          });

          const expected = codes
            .map((code, index) => ({
              code,
              id: propertyVoucherId(index),
              createdAt: BASE_TIME - (index % 3) * 1000,
            }))
            .filter((row) => row.code === 101)
            .sort((a, b) => b.createdAt - a.createdAt || Number(BigInt(b.id) - BigInt(a.id)))
            .map(({ id }) => id);

          const seen: string[] = [];
          let cursor: string | null | undefined;
          let page = 0;
          do {
            const params = new URLSearchParams({
              funder: PROPERTY_FUNDER,
              serviceCode: '101',
              limit: String(limit),
            });
            if (cursor) params.set('cursor', cursor);
            const response = await app.inject({
              method: 'GET',
              url: `/vouchers?${params}`,
              headers: { 'x-forwarded-for': `10.2.${page}.1` },
            });
            expect(response.statusCode).toBe(200);
            const body = response.json() as {
              nextCursor?: string | null;
              vouchers: { id: string; serviceCode: number }[];
            };
            expect(body.vouchers.every((voucher) => voucher.serviceCode === 101)).toBe(true);
            seen.push(...body.vouchers.map((voucher) => voucher.id));
            cursor = body.nextCursor;
            page += 1;
            expect(page).toBeLessThanOrEqual(expected.length + 1);
          } while (cursor);

          expect(seen).toEqual(expected);
          expect(new Set(seen).size).toBe(expected.length);
        },
      ),
      { numRuns: 20 },
    );
  }, 30_000);
});

describe('provider cursor pagination properties (#237)', () => {
  const SORT_PREFIX = 'GSORTPROP';

  async function clearSortProviders(): Promise<void> {
    await prisma.service.deleteMany({
      where: { providerAddress: { startsWith: SORT_PREFIX } },
    });
    await prisma.provider.deleteMany({ where: { address: { startsWith: SORT_PREFIX } } });
  }

  afterEach(clearSortProviders);

  it('returns every clinic exactly once for every sort order', async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            bucket: fc.integer({ min: 0, max: 3 }),
            country: fc.constantFrom('KE', 'NG', 'TZ'),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        fc.integer({ min: 1, max: 3 }),
        async (rows, limit) => {
          await clearSortProviders();
          await prisma.provider.createMany({
            data: rows.map((row, index) => ({
              address: `${SORT_PREFIX}${String(index).padStart(4, '0')}`,
              name: `Sortprop ${row.bucket}-${String(index).padStart(2, '0')}`,
              country: row.country,
              status: 'Active',
              registeredAt: new Date(BASE_TIME - row.bucket * 1000),
            })),
          });

          const all = rows.map((row, index) => ({
            address: `${SORT_PREFIX}${String(index).padStart(4, '0')}`,
            name: `Sortprop ${row.bucket}-${String(index).padStart(2, '0')}`,
            country: row.country,
            registeredAt: BASE_TIME - row.bucket * 1000,
          }));
          const expectedFor = (sort: 'name' | 'registered' | 'country') =>
            [...all]
              .sort((a, b) => {
                const primary =
                  sort === 'registered'
                    ? b.registeredAt - a.registeredAt
                    : sort === 'name'
                      ? a.name.localeCompare(b.name)
                      : a.country.localeCompare(b.country);
                if (primary !== 0) return primary;
                return sort === 'registered'
                  ? b.address.localeCompare(a.address)
                  : a.address.localeCompare(b.address);
              })
              .map((row) => row.address);

          let request = 0;
          for (const sort of ['name', 'registered', 'country'] as const) {
            const seen: string[] = [];
            let cursor: string | null | undefined;
            let page = 0;
            do {
              const params = new URLSearchParams({
                q: 'Sortprop',
                sort,
                limit: String(limit),
              });
              if (cursor) params.set('cursor', cursor);
              request += 1;
              const response = await app.inject({
                method: 'GET',
                url: `/providers?${params}`,
                headers: { 'x-forwarded-for': `10.1.${(request >>> 8) & 255}.${request & 255}` },
              });
              expect(response.statusCode).toBe(200);
              const body = response.json() as {
                nextCursor?: string | null;
                providers: { address: string }[];
              };
              seen.push(...body.providers.map((provider) => provider.address));
              cursor = body.nextCursor;
              page += 1;
              expect(page).toBeLessThanOrEqual(all.length + 1);
            } while (cursor);

            expect(seen, `${sort} must visit every clinic once`).toEqual(expectedFor(sort));
          }
        },
      ),
      { numRuns: 8 },
    );
  }, 30_000);
});

describe('list-query fuzz properties (#147)', () => {
  it('returns a handled response for arbitrary query strings', async () => {
    const routes = [
      '/vouchers',
      '/vouchers.csv',
      '/vouchers/due',
      '/providers',
      '/receipts',
      '/receipts/summary',
      '/attesters',
      '/services',
      '/countries',
      '/stats/daily',
      '/governance',
    ];
    let request = 0;

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.tuple(
            fc.string({ minLength: 0, maxLength: 32 }),
            fc.string({ minLength: 0, maxLength: 256 }),
          ),
          { maxLength: 8 },
        ),
        async (entries) => {
          const query = queryString(entries);
          for (const route of routes) {
            request += 1;
            const response = await app.inject({
              method: 'GET',
              url: query === '' ? route : `${route}?${query}`,
              headers: { 'x-forwarded-for': `10.${(request >>> 8) & 255}.${request & 255}.1` },
            });
            expect([200, 400]).toContain(response.statusCode);
          }
        },
      ),
      { numRuns: 50 },
    );
  }, 30_000);
});
