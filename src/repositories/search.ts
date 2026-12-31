/**
 * Full-text search reads for `GET /search`.
 *
 * Postgres matches with `to_tsvector('english', column) @@
 * plainto_tsquery('english', q)` and ranks with `ts_rank`; the search term is
 * always a bound parameter, never part of the SQL text. SQLite, used by local
 * development and the test suite, has no full-text operator, so it falls back
 * to a case-insensitive substring match with a flat rank.
 */
import { prisma } from '../db.js';
import { isPostgres } from '../lib/database.js';

export type VoucherHit = {
  id: string;
  funder: string;
  memo: string;
  createdAt: Date;
  rank: number;
};
export type ProviderHit = { address: string; name: string; rank: number };
export type ServiceHit = {
  id: string;
  code: number;
  label: string;
  description: string;
  rank: number;
};

export type SearchHits = {
  vouchers: VoucherHit[];
  providers: ProviderHit[];
  services: ServiceHit[];
};

export type SearchCounts = { vouchers: number; providers: number; services: number };

/** Up to `take` best matches from each of the three tables. */
export async function searchAll(q: string, take: number): Promise<SearchHits> {
  if (isPostgres) {
    const [vouchers, providers, services] = await Promise.all([
      prisma.$queryRaw<VoucherHit[]>`
        SELECT "id", "funder", "memo", "createdAt",
               ts_rank(to_tsvector('english', "memo"), plainto_tsquery('english', ${q}))::float8 AS "rank"
        FROM "Voucher"
        WHERE "memo" IS NOT NULL
          AND to_tsvector('english', "memo") @@ plainto_tsquery('english', ${q})
        ORDER BY "rank" DESC, "id" ASC
        LIMIT ${take}`,
      prisma.$queryRaw<ProviderHit[]>`
        SELECT "address", "name",
               ts_rank(to_tsvector('english', "name"), plainto_tsquery('english', ${q}))::float8 AS "rank"
        FROM "Provider"
        WHERE to_tsvector('english', "name") @@ plainto_tsquery('english', ${q})
        ORDER BY "rank" DESC, "address" ASC
        LIMIT ${take}`,
      prisma.$queryRaw<ServiceHit[]>`
        SELECT "id", "code", "label", "description",
               ts_rank(to_tsvector('english', "description"), plainto_tsquery('english', ${q}))::float8 AS "rank"
        FROM "Service"
        WHERE "description" IS NOT NULL
          AND to_tsvector('english', "description") @@ plainto_tsquery('english', ${q})
        ORDER BY "rank" DESC, "id" ASC
        LIMIT ${take}`,
    ]);
    return { vouchers, providers, services };
  }

  const [vouchers, providers, services] = await Promise.all([
    prisma.voucher.findMany({
      where: { memo: { contains: q } },
      select: { id: true, funder: true, memo: true, createdAt: true },
      orderBy: { id: 'asc' },
      take,
    }),
    prisma.provider.findMany({
      where: { name: { contains: q } },
      select: { address: true, name: true },
      orderBy: { address: 'asc' },
      take,
    }),
    prisma.service.findMany({
      where: { description: { contains: q } },
      select: { id: true, code: true, label: true, description: true },
      orderBy: { id: 'asc' },
      take,
    }),
  ]);
  return {
    vouchers: vouchers.map((v) => ({ ...v, memo: v.memo ?? '', rank: 0 })),
    providers: providers.map((p) => ({ ...p, rank: 0 })),
    services: services.map((s) => ({ ...s, description: s.description ?? '', rank: 0 })),
  };
}

/** How many rows in each table match. */
export async function countMatches(q: string): Promise<SearchCounts> {
  if (isPostgres) {
    const [[vouchers], [providers], [services]] = await Promise.all([
      prisma.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*) AS "n" FROM "Voucher"
        WHERE "memo" IS NOT NULL
          AND to_tsvector('english', "memo") @@ plainto_tsquery('english', ${q})`,
      prisma.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*) AS "n" FROM "Provider"
        WHERE to_tsvector('english', "name") @@ plainto_tsquery('english', ${q})`,
      prisma.$queryRaw<{ n: bigint }[]>`
        SELECT COUNT(*) AS "n" FROM "Service"
        WHERE "description" IS NOT NULL
          AND to_tsvector('english', "description") @@ plainto_tsquery('english', ${q})`,
    ]);
    return {
      vouchers: Number(vouchers?.n ?? 0),
      providers: Number(providers?.n ?? 0),
      services: Number(services?.n ?? 0),
    };
  }

  const [vouchers, providers, services] = await Promise.all([
    prisma.voucher.count({ where: { memo: { contains: q } } }),
    prisma.provider.count({ where: { name: { contains: q } } }),
    prisma.service.count({ where: { description: { contains: q } } }),
  ]);
  return { vouchers, providers, services };
}
