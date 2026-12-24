import type { Prisma } from '@prisma/client';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { prisma } from '../db.js';
import { cursorParam, deprecateOffset, limitParam, nextPageLink } from '../lib/cursor.js';
import { ApiError } from '../lib/errors.js';

const listQuery = z.object({
  // `?all=true` includes removed attesters; the default is only those who
  // can attest today.
  all: z
    .enum(['true', 'false'])
    .default('false')
    .transform((v) => v === 'true'),
  cursor: cursorParam,
  limit: limitParam,
  /** Deprecated (#482): kept for clients already paging by offset. */
  offset: z.coerce.number().int().min(0).default(0),
});

/**
 * Where one attester sits in the list order, as a keyset cursor (#482).
 *
 * The roster is ordered active first, then newest first, with the address
 * as the tie-break, so all three are needed to say "strictly after this
 * row". Like every cursor here it is opaque to the client: base64url JSON,
 * handed back unchanged.
 */
type AttesterCursor = { active: boolean; addedAt: string; address: string };

const ATTESTER_ORDER = [
  { active: 'desc' },
  { addedAt: 'desc' },
  { address: 'desc' },
] satisfies Prisma.AttesterOrderByWithRelationInput[];

function encodeAttesterCursor(row: { active: boolean; addedAt: Date; address: string }): string {
  const payload: AttesterCursor = {
    active: row.active,
    addedAt: row.addedAt.toISOString(),
    address: row.address,
  };
  return Buffer.from(JSON.stringify(payload)).toString('base64url');
}

function decodeAttesterCursor(cursor: string): AttesterCursor | null {
  try {
    const parsed = JSON.parse(
      Buffer.from(cursor, 'base64url').toString('utf8'),
    ) as Partial<AttesterCursor> | null;
    if (
      parsed !== null &&
      typeof parsed.active === 'boolean' &&
      typeof parsed.addedAt === 'string' &&
      typeof parsed.address === 'string' &&
      !Number.isNaN(new Date(parsed.addedAt).getTime())
    ) {
      return { active: parsed.active, addedAt: parsed.addedAt, address: parsed.address };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * The rows strictly after `c` in `ATTESTER_ORDER`. `active` sorts
 * descending, so every removed attester comes after any active cursor.
 */
function afterAttester(c: AttesterCursor): Prisma.AttesterWhereInput {
  const addedAt = new Date(c.addedAt);
  return {
    OR: [
      ...(c.active ? [{ active: false }] : []),
      { active: c.active, addedAt: { lt: addedAt } },
      { active: c.active, addedAt, address: { lt: c.address } },
    ],
  };
}

type AttesterRow = {
  address: string;
  active: boolean;
  addedAt: Date;
  removedAt: Date | null;
};

function serialise(a: AttesterRow, attestations: number) {
  return {
    address: a.address,
    active: a.active,
    addedAt: a.addedAt,
    removedAt: a.removedAt,
    attestations,
  };
}

/**
 * How many vouchers each attester has confirmed, in one query.
 *
 * Funders are asked to trust attesters, and "how much has this attester
 * confirmed" is the number that makes that trust checkable.
 */
async function attestationCounts(addresses: string[]): Promise<Map<string, number>> {
  if (addresses.length === 0) return new Map();

  const grouped = await prisma.voucher.groupBy({
    by: ['attestedBy'],
    where: { attestedBy: { in: addresses } },
    _count: { _all: true },
  });

  const counts = new Map<string, number>();
  for (const row of grouped) {
    if (row.attestedBy !== null) counts.set(row.attestedBy, row._count._all);
  }
  return counts;
}

/** Middle value of a sorted list; the mean of the two middle values when even. */
function median(sorted: number[]): number | null {
  if (sorted.length === 0) return null;
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[mid]! : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

/**
 * How an attester's confirmations have held up (#169).
 *
 * A voucher can only be disputed once it is attested, so every disputed
 * voucher an attester signed counts as disputed after attestation. That
 * includes disputes since resolved either way: `disputeReason` stays set
 * when the voucher moves on to Settled or Refunded.
 *
 * Only the two timestamps are read per voucher. An attester signs a bounded
 * share of vouchers, and SQLite has no portable median, so the median is
 * taken here rather than in SQL.
 */
async function attesterStats(address: string) {
  const attested = { attestedBy: address };
  const [attestations, disputedAfterAttestation, timed] = await Promise.all([
    prisma.voucher.count({ where: attested }),
    prisma.voucher.count({
      where: {
        ...attested,
        OR: [
          { status: 'Disputed' },
          { disputeReason: { not: null } },
          { disputeOutcome: { not: null } },
        ],
      },
    }),
    prisma.voucher.findMany({
      where: { ...attested, claimedAt: { not: null }, attestedAt: { not: null } },
      select: { claimedAt: true, attestedAt: true },
    }),
  ]);

  const waits = timed
    .map((v) => (v.attestedAt!.getTime() - v.claimedAt!.getTime()) / 1000)
    .sort((a, b) => a - b);
  const med = median(waits);

  return {
    attestations,
    disputedAfterAttestation,
    medianSecondsFromClaim: med === null ? null : Math.round(med),
  };
}

/**
 * The attesters trusted to confirm care.
 *
 * By default only active attesters are listed — the set that can attest
 * right now. `?all=true` adds those that were removed, so the roster can
 * be audited over time rather than only as it stands today.
 */
export function attesterRoutes(app: FastifyInstance): void {
  app.get('/attesters', async (req, reply) => {
    const parsed = listQuery.safeParse(req.query);
    if (!parsed.success) {
      throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
    }
    const { all, cursor, limit, offset } = parsed.data;

    const where: Prisma.AttesterWhereInput = all ? {} : { active: true };

    // One more row than the page, so "is there a next page" needs no count.
    const page = async (rows: AttesterRow[]) => {
      const hasNext = rows.length > limit;
      const shown = hasNext ? rows.slice(0, limit) : rows;
      const last = shown[shown.length - 1];
      const nextCursor = hasNext && last ? encodeAttesterCursor(last) : null;
      const link = nextPageLink(req.url, nextCursor);
      if (link) reply.header('link', link);
      const counts = await attestationCounts(shown.map((r) => r.address));
      return {
        nextCursor,
        attesters: shown.map((a) => serialise(a, counts.get(a.address) ?? 0)),
      };
    };

    if (cursor) {
      const decoded = decodeAttesterCursor(cursor);
      if (!decoded) throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
      const rows = await prisma.attester.findMany({
        where: { AND: [where, afterAttester(decoded)] },
        orderBy: ATTESTER_ORDER,
        take: limit + 1,
      });
      // Keyset pages look forward only, so `total` is not free and is not
      // sent, as on every other cursor list (ADR-0002).
      return { limit, ...(await page(rows)) };
    }

    deprecateOffset(req.query, reply);
    const [rows, total] = await Promise.all([
      prisma.attester.findMany({ where, orderBy: ATTESTER_ORDER, take: limit + 1, skip: offset }),
      prisma.attester.count({ where }),
    ]);
    return { total, limit, offset, ...(await page(rows)) };
  });

  app.get('/attesters/:address', async (req) => {
    const { address } = req.params as { address: string };
    const attester = await prisma.attester.findUnique({ where: { address } });
    if (!attester) throw new ApiError(404, 'attester_not_found', 'Attester not found');

    const attestations = await prisma.voucher.count({ where: { attestedBy: address } });
    return serialise(attester, attestations);
  });

  /**
   * Activity and dispute record for one attester (#169): how many vouchers
   * it attested, how many of those were later disputed, and the median time
   * from claim to attestation in seconds (`null` before any timed
   * attestation). Lets a funder judge an attester before trusting it.
   */
  app.get('/attesters/:address/stats', async (req) => {
    const { address } = req.params as { address: string };
    const attester = await prisma.attester.findUnique({ where: { address } });
    if (!attester) throw new ApiError(404, 'attester_not_found', 'Attester not found');

    return { address, active: attester.active, ...(await attesterStats(address)) };
  });
}
