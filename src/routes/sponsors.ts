import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { prisma } from '../db.js';
import { fromBaseUnits } from '../lib/amounts.js';
import {
  cursorParam,
  decodeCursor,
  deprecateOffset,
  encodeCursor,
  limitParam,
  nextPageLink,
} from '../lib/cursor.js';
import { ApiError } from '../lib/errors.js';
import { applyFields, parseFields } from '../lib/fields.js';
import { LIST_ROUTE_RATE_LIMIT } from '../lib/rate-limits.js';
import { EMPTY_SPONSOR_TOTALS, serialiseSponsor, totalsBySponsor } from '../lib/sponsors.js';
import * as sponsorRepository from '../repositories/sponsors.js';

type SponsorRows = Awaited<ReturnType<typeof sponsorRepository.listSponsors>>;

const listQuery = z.object({
  cursor: cursorParam,
  limit: limitParam,
  offset: z.coerce.number().int().min(0).default(0),
  fields: z.string().max(512).optional(),
});

/** Top-level keys the sponsor routes emit: the allow-list for `?fields=`. */
const SPONSOR_FIELDS = [
  'address',
  'available',
  'availableDisplay',
  'availableAsOf',
  'matchBps',
  'capPerVoucher',
  'capPerVoucherDisplay',
  'minVoucherAmount',
  'minVoucherAmountDisplay',
  'minVoucherAgeSecs',
  'rulesAt',
  'firstSeenAt',
  'deposited',
  'depositedDisplay',
  'withdrawn',
  'withdrawnDisplay',
  'matchCount',
  'openMatchCount',
  'settledMatchCount',
  'refundedMatchCount',
  'matchedAmount',
  'matchedAmountDisplay',
  'settledMatchedAmount',
  'settledMatchedAmountDisplay',
  'refundedMatchedAmount',
  'refundedMatchedAmountDisplay',
] as const;

/**
 * The sponsors of the matching-funding desk, and what each has matched.
 *
 * Both routes are empty while `SPONSOR_CONTRACT_ID` is unset, which is the
 * whole point of making that variable optional: the desk is not deployed
 * everywhere, and a directory of nobody is a truer answer than a 503.
 */
export function sponsorRoutes(app: FastifyInstance): void {
  app.get(
    '/sponsors',
    {
      config: { rateLimit: LIST_ROUTE_RATE_LIMIT },
      schema: {
        summary: 'Sponsors of the matching-funding desk',
        description:
          'One row per sponsor the indexer has seen, most recently seen first, with its terms, ' +
          'the budget the contract last reported for it, and totals over the matches it has made. ' +
          'Accepts `?fields=`; empty while `SPONSOR_CONTRACT_ID` is unset, which is a valid state ' +
          'rather than a failure — a directory of nobody is a truer answer than a 503.',
      },
    },
    async (req, reply) => {
      const parsed = listQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }
      const { cursor, limit, offset, fields } = parsed.data;

      const fieldSet = parseFields(fields, SPONSOR_FIELDS, 'GET /sponsors');
      const project = <T extends Record<string, unknown>>(rows: T[]): Partial<T>[] =>
        fieldSet ? rows.map((row) => applyFields(row, fieldSet)) : rows;

      const serialiseRows = async (rows: SponsorRows) => {
        const totals = await totalsBySponsor(rows.map((row) => row.address));
        return rows.map((row) =>
          serialiseSponsor(row, totals.get(row.address) ?? EMPTY_SPONSOR_TOTALS),
        );
      };

      if (cursor) {
        const decoded = decodeCursor(cursor);
        if (!decoded) throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
        const rows = await serialiseRows(
          await sponsorRepository.listSponsorsAfter(
            { firstSeenAt: new Date(decoded.createdAt), address: decoded.id },
            limit + 1,
          ),
        );
        const hasNext = rows.length > limit;
        const page = hasNext ? rows.slice(0, limit) : rows;
        const last = page[page.length - 1];
        const nextCursor = hasNext && last ? encodeCursor(last.firstSeenAt, last.address) : null;
        const link = nextPageLink(req.url, nextCursor);
        if (link) reply.header('link', link);
        return { limit, nextCursor, sponsors: project(page) };
      }

      deprecateOffset(req.query, reply);
      const [sponsors, total] = await Promise.all([
        sponsorRepository.listSponsors({ take: limit + 1, skip: offset }).then(serialiseRows),
        sponsorRepository.countSponsors(),
      ]);
      const hasNext = sponsors.length > limit;
      const page = hasNext ? sponsors.slice(0, limit) : sponsors;
      const last = page[page.length - 1];
      // Always present on the last offset page too: an absent value is null
      // under the API field-presence policy, never an omitted key.
      const nextCursor = hasNext && last ? encodeCursor(last.firstSeenAt, last.address) : null;
      const link = nextPageLink(req.url, nextCursor);
      if (link) reply.header('link', link);

      return { total, limit, offset, nextCursor, sponsors: project(page) };
    },
  );

  app.get(
    '/sponsors/:address/impact',
    {
      schema: {
        tags: ['sponsors'],
        summary: 'Impact report for one sponsor',
        description:
          'Total amount matched across all vouchers, how many distinct beneficiaries were reached, ' +
          'and how the matches split by the clinic country. Beneficiaries are counted by their ' +
          'opaque reference on the matched voucher, so the same patient never counts twice. ' +
          '404 `sponsor_not_found` for an address the desk has never seen.',
      },
    },
    async (req) => {
      const { address } = req.params as { address: string };
      const sponsor = await prisma.sponsor.findUnique({
        where: { address },
        select: { address: true },
      });
      if (!sponsor) throw new ApiError(404, 'sponsor_not_found', 'Sponsor not found');

      const matches = await prisma.sponsorMatch.findMany({
        where: { sponsorAddress: address },
        select: {
          matchedVoucherId: true,
          originalVoucherId: true,
          providerAddress: true,
          amount: true,
        },
        orderBy: [{ matchedAt: 'asc' }, { matchedVoucherId: 'asc' }],
      });

      const providerAddresses = [...new Set(matches.map((m) => m.providerAddress))];
      const voucherIds = [
        ...new Set(matches.flatMap((m) => [m.matchedVoucherId, m.originalVoucherId])),
      ];
      const [providers, vouchers] = await Promise.all([
        providerAddresses.length
          ? prisma.provider.findMany({
              where: { address: { in: providerAddresses } },
              select: { address: true, country: true },
            })
          : Promise.resolve([]),
        voucherIds.length
          ? prisma.voucher.findMany({
              where: { id: { in: voucherIds } },
              select: { id: true, beneficiaryRef: true },
            })
          : Promise.resolve([]),
      ]);
      const countryByProvider = new Map(providers.map((p) => [p.address, p.country]));
      const beneficiaryByVoucher = new Map(vouchers.map((v) => [v.id, v.beneficiaryRef]));

      let totalMatched = 0n;
      const beneficiaries = new Set<string>();
      const byCountry = new Map<string, { matchCount: number; amount: bigint }>();

      for (const match of matches) {
        totalMatched += BigInt(match.amount);
        const beneficiary =
          beneficiaryByVoucher.get(match.matchedVoucherId) ??
          beneficiaryByVoucher.get(match.originalVoucherId);
        if (beneficiary) beneficiaries.add(beneficiary);

        const country = countryByProvider.get(match.providerAddress) ?? '??';
        const bucket = byCountry.get(country) ?? { matchCount: 0, amount: 0n };
        bucket.matchCount += 1;
        bucket.amount += BigInt(match.amount);
        byCountry.set(country, bucket);
      }

      return {
        address,
        totalMatched: totalMatched.toString(),
        totalMatchedDisplay: fromBaseUnits(totalMatched.toString()),
        matchCount: matches.length,
        beneficiariesReached: beneficiaries.size,
        geographicDistribution: [...byCountry.entries()]
          .map(([country, bucket]) => ({
            country,
            matchCount: bucket.matchCount,
            totalMatched: bucket.amount.toString(),
            totalMatchedDisplay: fromBaseUnits(bucket.amount.toString()),
          }))
          .sort((a, b) => b.matchCount - a.matchCount || a.country.localeCompare(b.country)),
      };
    },
  );

  app.get(
    '/sponsors/:address',
    {
      schema: {
        summary: 'One sponsor: terms, budget and match totals',
        description:
          'The same object `GET /sponsors` serves for this address. `available` is what the ' +
          'contract reported at the last budget movement, not what the desk holds now: matching ' +
          'spends budget without emitting a budget event. 404 `sponsor_not_found` for an address ' +
          'the desk has never seen.',
      },
    },
    async (req) => {
      const { address } = req.params as { address: string };
      const row = await sponsorRepository.findSponsor(address);
      if (!row) throw new ApiError(404, 'sponsor_not_found', 'Sponsor not found');

      const totals = await totalsBySponsor([address]);
      return serialiseSponsor(row, totals.get(address) ?? EMPTY_SPONSOR_TOTALS);
    },
  );
}
