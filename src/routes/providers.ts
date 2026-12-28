import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { compareBaseUnits, decimalString, fromBaseUnits } from '../lib/amounts.js';
import { nextAvailableSlots, parseServiceHours } from '../lib/availability.js';
import { env } from '../env.js';
import { listPrisma as prisma } from '../db.js';
import { isPostgres } from '../lib/database.js';
import {
  ONBOARDING_DOCUMENT_STATUSES,
  REQUIRED_PROVIDER_DOCUMENTS,
  VERIFICATION_STATUSES,
  providerOnboarding,
} from '../lib/provider-onboarding.js';
import { negotiateLanguage } from '../lib/i18n.js';
import {
  countParam,
  cursorParam,
  decodeCursor,
  decodeSortCursor,
  encodeSortCursor,
  limitParam,
  nextPageLink,
  deprecateOffset,
} from '../lib/cursor.js';
import { ApiError } from '../lib/errors.js';
import { applyFields, columnSelect, includesField, parseFields } from '../lib/fields.js';
import { LIST_ROUTE_RATE_LIMIT } from '../lib/rate-limits.js';
import {
  providerMetadataErrorOf,
  providerMetadataOf,
  storedMetadataStatus,
} from '../lib/provider-metadata.js';
import { MAX_RADIUS_KM, parseNear, rankByDistance } from '../lib/geo.js';
import { periodStart, utcDateString, type Granularity } from '../lib/daily-stats.js';
import { serialiseProviderDetail, openVoucherCounts } from '../lib/providers.js';
import { accountAddress } from '../lib/stellar-address.js';
import { formatServicePrice } from '../lib/services.js';
import * as providerRepository from '../repositories/providers.js';
import {
  dateColumnOf,
  PROVIDER_SORTS,
  type DirectoryRow,
  type ProviderSort,
} from '../repositories/providers.js';
import * as serviceRepository from '../repositories/services.js';
import type { SortDirection } from '../repositories/types.js';
import * as voucherRepository from '../repositories/vouchers.js';

const listQuery = z.object({
  status: z.enum(['Pending', 'Active', 'Suspended', 'Retired']).optional(),
  country: z.string().length(2).optional(),
  q: z.string().min(1).max(64).optional(),
  addresses: z
    .string()
    .optional()
    .transform((value, ctx) => {
      if (value === undefined) return undefined;
      const addresses = value.split(',').map((address) => address.trim());
      if (addresses.length > 50) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'addresses must contain at most 50 entries',
        });
        return z.NEVER;
      }
      if (addresses.some((address) => !accountAddress.safeParse(address).success)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          message: 'addresses must contain valid Stellar account addresses',
        });
        return z.NEVER;
      }
      return addresses;
    }),
  // A clinic is listed only when it has this service active: a code the
  // clinic paused or removed is not an offering (#238).
  serviceCode: z.coerce.number().int().min(0).max(2_147_483_647).optional(),
  // Incremental sync (#234): only clinics written at or after this instant.
  updatedSince: z.string().max(64).datetime({ offset: true }).optional(),
  sort: z.enum(PROVIDER_SORTS).default('registered'),
  order: z.enum(['asc', 'desc']).optional(),
  cursor: cursorParam,
  limit: limitParam,
  offset: z.coerce.number().int().min(0).default(0),
  fields: z.string().max(512).optional(),
  count: countParam,
  // Distance search (#158): both are required together, and `sort`/`order`/
  // `cursor` do not apply to the distance order.
  near: z.string().max(64).optional(),
  radiusKm: z.coerce.number().positive().max(MAX_RADIUS_KM).optional(),
});

/** Top-level keys the provider list items emit: the allow-list for `?fields=` (#166). */
const PROVIDER_FIELDS = [
  'address',
  'name',
  'country',
  'status',
  'statusReason',
  'registeredAt',
  // The cached off-chain document (#159): requestable like any other
  // field, so a clinic card asking only for hours and a phone number
  // does not also download every service price.
  'metadata',
  // The fetch state beside it (#271): `pending`, `ok` or `failed`, and a
  // short error code the clinic can act on. Requestable like any other
  // field, so a status banner does not download the document.
  'metadataStatus',
  'metadataError',
  // Clinic capacity read model (#316): the cap indexed from the registry and
  // the live count of open (Funded + Claimed) vouchers, so a funder can see
  // a clinic is full before funding it.
  'capacity',
  'openVouchers',
  'services',
  // When the indexer last wrote this clinic: the watermark for `updatedSince` (#234).
  'updatedAt',
] as const;

/** Every voucher status, in the order the contract moves through them. */
const VOUCHER_STATUSES = [
  'Funded',
  'Claimed',
  'Attested',
  'Settled',
  'Disputed',
  'Refunded',
] as const;

/**
 * The directory columns every page needs, whatever was asked for (#321):
 * `registeredAt` and `address` are the keyset cursor, and the row cannot be
 * paged or keyed without them. `sort=updated` adds `updatedAt`, its keyset
 * (#234), in `providerSelect()`.
 */
const PROVIDER_ALWAYS = ['address', 'registeredAt'] as const;

/** The response fields that are not a column of the same name. */
const PROVIDER_DERIVED: Record<string, readonly string[]> = {
  // A relation, not a column, and read on request only — see below.
  services: [],
  // A grouped count over the vouchers, not a column of the provider row.
  openVouchers: [],
};

/**
 * The directory row narrowed to the columns the response is built from (#321).
 *
 * The service catalogue — a second, batched read of the whole price list —
 * runs only when the fieldset asks for `services`; a card showing a clinic's
 * hours and phone number does not download its prices to prove it did not
 * need them. When it does run, it reads the three columns the list carries,
 * where `include` brought the row's flags and foreign keys too.
 *
 * `metadata` — the cached off-chain document, up to 64 KB of JSON — is the
 * column this cuts out of a request that does not want it, which is the whole
 * reason a clinic list asking for hours and a phone number asked for them.
 */
function providerSelect(fieldSet: readonly string[] | null, sort?: ProviderSort) {
  return {
    ...columnSelect(fieldSet, PROVIDER_FIELDS, PROVIDER_ALWAYS, PROVIDER_DERIVED),
    // The keyset of `sort=updated` (#234), whatever the fieldset carries.
    ...(sort === 'updated' ? { updatedAt: true } : {}),
    ...(includesField(fieldSet, 'services')
      ? {
          services: {
            where: { active: true },
            // Without an explicit order Postgres returns the catalogue in
            // physical row order, which an update to one service changes.
            // Service codes are unique per clinic, so they order it stably.
            orderBy: { code: 'asc' as const },
            select: {
              code: true,
              label: true,
              price: true,
              upcomingPrice: true,
              upcomingFrom: true,
            },
          },
        }
      : {}),
  };
}

/** One clinic as the directory lists it. */
function formatProvider(p: DirectoryRow, openVouchers: number, now: Date) {
  return {
    address: p.address,
    name: p.name,
    country: p.country,
    status: p.status,
    statusReason: p.statusReason ?? null,
    registeredAt: p.registeredAt,
    // The cached, validated document the clinic published off chain
    // (#159); null until one was fetched, so clients treat it as
    // optional rather than a second request they must make.
    metadata: providerMetadataOf(p),
    // #271: the last fetch state and its short error code, so a clinic can
    // see a broken link on its own page instead of silently serving nothing.
    metadataStatus: storedMetadataStatus(p.metadataStatus ?? null),
    metadataError: providerMetadataErrorOf({ metadataError: p.metadataError ?? null }),
    // #316: the cap indexed from the registry (`0` means unlimited, null
    // when the clinic has never set one) and the vouchers open against it.
    capacity: p.capacity ?? null,
    openVouchers,
    services: (p.services ?? []).map((s) => ({
      code: s.code,
      label: s.label,
      ...formatServicePrice(s, now),
    })),
    // #234: the last write to the clinic row, so a mirror knows which
    // `updatedSince` to ask with next.
    updatedAt: p.updatedAt,
  };
}

const availabilityQuery = z.object({
  from: z
    .string()
    .refine((value) => !Number.isNaN(Date.parse(value)), 'must be an ISO 8601 instant')
    .optional(),
  days: z.coerce.number().int().min(1).max(30).default(7),
  limit: z.coerce.number().int().min(1).max(100).default(10),
  slotMinutes: z.coerce.number().int().min(5).max(240).default(30),
});

const availabilityTimeRange = z.object({
  open: z.string(),
  close: z.string(),
});

const availabilitySchedule = z.object({
  sun: z.array(availabilityTimeRange),
  mon: z.array(availabilityTimeRange),
  tue: z.array(availabilityTimeRange),
  wed: z.array(availabilityTimeRange),
  thu: z.array(availabilityTimeRange),
  fri: z.array(availabilityTimeRange),
  sat: z.array(availabilityTimeRange),
});

const providerAvailabilityResponse = z.object({
  providerAddress: z.string(),
  name: z.string(),
  status: z.string(),
  timezone: z.literal('UTC'),
  acceptingVouchers: z
    .boolean()
    .describe(
      'True when the clinic is Active, has at least one active and available service, and is below its voucher capacity (capacity 0 or null means unlimited).',
    ),
  serviceHours: availabilitySchedule
    .nullable()
    .describe('Normalised weekly hours in UTC; null when no parseable hours were published.'),
  nextAvailableSlots: z.array(
    z.object({
      start: z.string(),
      end: z.string(),
    }),
  ),
  services: z.array(
    z.object({
      code: z.number().int(),
      label: z.string(),
    }),
  ),
});

const providerStatsResponse = z.object({
  address: z.string(),
  name: z.string(),
  status: z.string(),
  vouchers: z.number().int().nonnegative(),
  byStatus: z.record(z.string(), z.number().int().nonnegative()),
  settledVouchers: z.number().int().nonnegative(),
  settledValue: z.string().describe('Total settled amount as a base-unit decimal string.'),
  settledValueDisplay: z.string(),
  medianClaimSeconds: z
    .number()
    .nonnegative()
    .nullable()
    .describe(
      'Median seconds from voucher creation to claim (claimedAt - createdAt). ' +
        'Only complete, non-negative intervals for this provider are included, regardless of current status. ' +
        'Null when none exist; even sample counts average the middle two without rounding.',
    ),
  medianAttestationSeconds: z
    .number()
    .nonnegative()
    .nullable()
    .describe(
      'Median seconds from claim to attestation (attestedAt - claimedAt). ' +
        'Only complete, non-negative intervals for this provider are included, regardless of current status. ' +
        'Null when none exist; even sample counts average the middle two without rounding.',
    ),
});

const providerStatsResponses = {
  200: providerStatsResponse,
};

const onboardingParams = z.object({ address: accountAddress });

/** The onboarding status a clinic sees while getting ready to accept vouchers (#454). */
const onboardingResponse = z.object({
  address: z.string(),
  name: z.string(),
  status: z.string().describe('Raw registry status: Pending, Active, Suspended or Retired.'),
  verificationStatus: z.enum(VERIFICATION_STATUSES),
  verified: z.boolean().describe('True once the registry status is Active.'),
  ready: z.boolean().describe('True when verified and every required document is received.'),
  documents: z.array(
    z.object({
      key: z.enum(REQUIRED_PROVIDER_DOCUMENTS),
      label: z.string(),
      status: z.enum(ONBOARDING_DOCUMENT_STATUSES),
      reason: z.string().nullable(),
    }),
  ),
  missingDocuments: z.array(z.enum(REQUIRED_PROVIDER_DOCUMENTS)),
  nextSteps: z.array(z.string()),
});

/**
 * One entry of `GET /providers/:address/services` (#314).
 *
 * `price` is what the service costs now — the scheduled price once its time
 * has come, which is why `upcomingPrice` is null from that moment on (#315).
 */
const clinicServiceEntry = z.object({
  code: z.number().int().nonnegative(),
  label: z.string(),
  price: z.string().describe('Price in effect, as a base-unit decimal string.'),
  priceDisplay: z.string(),
  active: z.boolean().describe('False once the clinic delisted the service.'),
  upcomingPrice: z
    .string()
    .nullable()
    .describe('Price scheduled to take effect, or null when nothing is pending.'),
  upcomingFrom: z
    .string()
    .nullable()
    .describe('ISO instant `upcomingPrice` takes effect; null with no pending schedule.'),
});

const clinicServicesResponse = z.object({
  providerAddress: z.string(),
  name: z.string(),
  total: z.number().int().nonnegative().describe('Entries matching the filters.'),
  services: z.array(clinicServiceEntry),
});

/**
 * The query filters `GET /providers/:address/services` accepts (#314), in one
 * place so the parser and the OpenAPI fragment cannot drift apart.
 *
 * `active` is absent by default — the route can then replace the array
 * embedded in `GET /providers/:address` without changing what a client sees.
 * Prices are i128 decimal strings, so the price sort runs in memory on BigInt
 * rather than in the database, where `"900000000"` sorts above `"30000000000"`.
 */
const CLINIC_SERVICE_FILTERS = {
  active: ['true', 'false'],
  sort: ['price', 'code'],
  order: ['asc', 'desc'],
} as const;

const clinicServicesQuery = z.object({
  active: z.enum(CLINIC_SERVICE_FILTERS.active).optional(),
  sort: z.enum(CLINIC_SERVICE_FILTERS.sort).default('price'),
  order: z.enum(CLINIC_SERVICE_FILTERS.order).default('asc'),
});

/**
 * The default direction matches the route's historical newest-first order;
 * `updated` is a sync walk and reads oldest change first (#234).
 */
function directionOf(sort: ProviderSort, order: SortDirection | undefined): SortDirection {
  return order ?? (sort === 'registered' ? 'desc' : 'asc');
}

/** The column value a cursor stores for this ordering. */
function sortKeyOf(row: DirectoryRow, sort: ProviderSort): string | Date {
  if (sort === 'registered') return row.registeredAt;
  // `providerSelect(fieldSet, 'updated')` always reads the keyset column.
  if (sort === 'updated') return row.updatedAt!;
  return sort === 'name' ? row.name : row.country;
}

/** Numeric median; keep fractional seconds when averaging an even sample. */
function median(values: number[]): number | null {
  if (values.length === 0) return null;
  values.sort((a, b) => a - b);
  const middle = Math.floor(values.length / 2);
  return values.length % 2 === 1 ? values[middle]! : (values[middle - 1]! + values[middle]!) / 2;
}

/** Case-insensitive on Postgres; SQLite's LIKE is already case-insensitive for ASCII. */
function nameContains(q: string): { contains: string; mode?: string } {
  const filter: { contains: string; mode?: string } = { contains: q };
  if (isPostgres) filter.mode = 'insensitive';
  return filter;
}

const ANALYTICS_GRANULARITIES = {
  day: 'day',
  daily: 'day',
  week: 'week',
  weekly: 'week',
  month: 'month',
  monthly: 'month',
} as const;

const analyticsQuery = z.object({
  days: z.coerce.number().int().min(1).max(365).default(30),
  granularity: z
    .enum(['day', 'week', 'month', 'daily', 'weekly', 'monthly'])
    .default('day')
    .transform((value): Granularity => ANALYTICS_GRANULARITIES[value]),
  fill: z
    .enum(['true', 'false'])
    .default('true')
    .transform((value) => value === 'true'),
});

function averageRating(sum: number, count: number): number | null {
  if (count === 0) return null;
  return Math.round((sum / count) * 100) / 100;
}

export function providerRoutes(app: FastifyInstance): void {
  app.get(
    '/providers',
    {
      schema: {
        summary: 'List clinics, optionally filtered by service and sortable',
        description:
          'Filters: `status`, `country`, `q` (name contains, case-insensitive), ' +
          '`addresses` (comma-separated Stellar account addresses, at most 50), ' +
          '`serviceCode` (clinics with that service active) and `updatedSince` ' +
          '(ISO 8601, inclusive: clinics written at or after it). Sorts by `sort=name`, ' +
          '`registered` (default), `country` or `updated` (last write, for ' +
          'incremental sync), with `order=asc` or `desc` ' +
          '(default: `desc` for `registered`, `asc` otherwise). The sort and ' +
          'order are encoded in `nextCursor`; a cursor from another ordering is ' +
          '`400 invalid_cursor`.',
      },
      config: { rateLimit: LIST_ROUTE_RATE_LIMIT },
    },
    async (req, reply) => {
      const parsed = listQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }
      const {
        status,
        country,
        q,
        addresses,
        serviceCode,
        updatedSince,
        sort,
        cursor,
        limit,
        offset,
        fields,
        count,
        near,
        radiusKm,
      } = parsed.data;
      const order = directionOf(sort, parsed.data.order);
      const filter = {
        status,
        country,
        q,
        addresses,
        serviceCode,
        updatedSince: updatedSince ? new Date(updatedSince) : undefined,
      };

      const fieldSet = parseFields(fields, PROVIDER_FIELDS, 'GET /providers');
      const project = <T extends Record<string, unknown>>(rows: T[]): Partial<T>[] =>
        fieldSet ? rows.map((r) => applyFields(r, fieldSet)) : rows;

      // One grouped count for the whole page, never one per clinic (#316) — and
      // only when the fieldset actually carries the count (#321).
      const formatPage = async (page: DirectoryRow[]) => {
        const openBy = includesField(fieldSet, 'openVouchers')
          ? await openVoucherCounts(page.map((p) => p.address))
          : new Map<string, number>();
        // One instant for the page, so two rows cannot disagree about whether a
        // schedule has taken effect (#315).
        const now = new Date();
        return page.map((p) => formatProvider(p, openBy.get(p.address) ?? 0, now));
      };

      if (near !== undefined || radiusKm !== undefined) {
        if (near === undefined || radiusKm === undefined) {
          throw new ApiError(400, 'invalid_query', '`near` and `radiusKm` must be given together');
        }
        const origin = parseNear(near);
        if (!origin) {
          throw new ApiError(
            400,
            'invalid_query',
            '`near` must be `lat,lng` with latitude in [-90, 90] and longitude in [-180, 180]',
          );
        }
        if (cursor) {
          throw new ApiError(400, 'invalid_cursor', 'A cursor cannot be combined with near');
        }
        // Coordinates are kept in the cached metadata document, not a column,
        // so the radius is applied here over the rows the filters select. The
        // whole match set is read for that; it is paged by offset because a
        // distance order has no keyset cursor.
        const candidates = await providerRepository.listProvidersWithMetadata(
          filter,
          providerSelect(fieldSet),
        );
        const ranked = rankByDistance(
          candidates,
          origin,
          radiusKm,
          (p) => providerMetadataOf(p)?.location,
          (p) => p.address,
        );
        const pageRows = ranked.slice(offset, offset + limit);
        const providers = project(await formatPage(pageRows.map((r) => r.item)));
        return {
          ...(count ? { total: ranked.length } : {}),
          limit,
          offset,
          providers: providers.map((p, i) => ({
            ...p,
            distanceKm: Math.round(pageRows[i]!.distanceKm * 1000) / 1000,
          })),
        };
      }

      if (cursor) {
        // A cursor issued for another ordering cannot be resumed here: its key
        // is a different column, so continuing would skip or repeat rows. A
        // legacy cursor (before sort support) carries no sort and is only valid
        // for the historical registered/desc order.
        const sortCursor = decodeSortCursor(cursor);
        const legacyCursor = sortCursor ? null : decodeCursor(cursor);
        if (!sortCursor && !legacyCursor) {
          throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
        }
        const cursorSort = sortCursor?.sort ?? 'registered';
        const cursorOrder = sortCursor?.order ?? 'desc';
        if (cursorSort !== sort || cursorOrder !== order) {
          throw new ApiError(400, 'invalid_cursor', 'Cursor belongs to another sort order');
        }
        const value = sortCursor?.value ?? legacyCursor!.createdAt;
        const address = sortCursor?.id ?? legacyCursor!.id;
        if (dateColumnOf(sort) && Number.isNaN(new Date(value).getTime())) {
          throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
        }

        const rows = await providerRepository.listProviders({
          filter,
          select: providerSelect(fieldSet, sort),
          sort,
          order,
          take: limit + 1,
          after: { value, address },
        });
        const hasNext = rows.length > limit;
        const page = hasNext ? rows.slice(0, limit) : rows;
        const last = page[page.length - 1];
        const nextCursor =
          hasNext && last
            ? encodeSortCursor(sortKeyOf(last, sort), last.address, sort, order)
            : null;
        const link = nextPageLink(req.url, nextCursor);
        if (link) reply.header('link', link);
        // #247: the count is over the same filters, without the cursor.
        const total = count ? await providerRepository.countProviders(filter) : undefined;
        return {
          ...(total === undefined ? {} : { total }),
          limit,
          nextCursor,
          providers: project(await formatPage(page)),
        };
      }

      deprecateOffset(req.query, reply);
      const [rows, total] = await Promise.all([
        providerRepository.listProviders({
          filter,
          select: providerSelect(fieldSet, sort),
          sort,
          order,
          take: limit + 1,
          skip: offset,
        }),
        // #247: skipped entirely unless `?count=true` asked for it.
        count ? providerRepository.countProviders(filter) : Promise.resolve(undefined),
      ]);

      const hasNext = rows.length > limit;
      const page = hasNext ? rows.slice(0, limit) : rows;
      const last = page[page.length - 1];
      // Always present on the last offset page too: an absent value is null
      // under the API field-presence policy, never an omitted key.
      const nextCursor =
        hasNext && last ? encodeSortCursor(sortKeyOf(last, sort), last.address, sort, order) : null;
      const link = nextPageLink(req.url, nextCursor);
      if (link) reply.header('link', link);

      return {
        ...(total === undefined ? {} : { total }),
        limit,
        offset,
        nextCursor,
        providers: project(await formatPage(page)),
      };
    },
  );

  app.get('/providers/:address', async (req) => {
    const { address } = req.params as { address: string };
    const p = await providerRepository.findProviderWithServices(address);
    if (!p) throw new ApiError(404, 'provider_not_found', 'Provider not found');

    // The same record `?include=provider` embeds on the voucher routes
    // (#167), so a clinic fetched on its own and one embedded in a voucher
    // page are identical.
    const openBy = await openVoucherCounts([address]);
    return serialiseProviderDetail(p, openBy.get(address) ?? 0);
  });

  /**
   * Where a clinic is in onboarding (#454): its registry verification state,
   * the required documents still missing, and the steps to finish.
   *
   * Verification on chain and the off-chain documents are independent, so an
   * unverified clinic is a normal 200 answer rather than an error. A malformed
   * address is `400 invalid_query` and a well-formed address the registry has
   * never seen is `404 provider_not_found`, matching the other error paths.
   */
  app.get(
    '/providers/:address/onboarding',
    {
      schema: {
        tags: ['providers'],
        summary: 'Provider verification status, missing documents and next steps',
        description:
          'Reports `verificationStatus` derived from the registry status, `verified`, ' +
          '`ready`, the state and reason of every required document, `missingDocuments` ' +
          'and the ordered `nextSteps` to complete onboarding. A `Pending`, ' +
          '`Suspended` or `Retired` provider is a valid 200 answer, not an error. ' +
          'The `{address}` must be a valid Stellar account address.',
        response: { 200: onboardingResponse },
      },
    },
    async (req) => {
      const parsed = onboardingParams.safeParse(req.params);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }
      const { address } = parsed.data;
      const provider = await providerRepository.findProviderOnboarding(address);
      if (!provider) throw new ApiError(404, 'provider_not_found', 'Provider not found');
      return providerOnboarding(provider);
    },
  );

  /**
   * A clinic's price list on its own (#314).
   *
   * The same entries `GET /providers/:address` embeds, but fetchable by
   * themselves: a price list changes far more often than the clinic profile
   * around it, and a client that only needs the catalogue should not pay for
   * the rest of the record — or lose the ETag on the big one.
   *
   * Sorted by price ascending by default, because the reason to open a price
   * list is to compare the prices in it. Amounts are i128 decimal strings, so
   * the comparison is BigInt; a database or string sort would put `900000000`
   * before `30000000000`.
   */
  /**
   * A clinic's service hours and next bookable slots (#487).
   *
   * Hours come from the cached off-chain metadata (`metadata.hours`, either a
   * summary string or a per-day object) and are interpreted in UTC because the
   * metadata schema carries no timezone. Slots are derived from those hours in
   * fixed `slotMinutes` windows, starting at or after `from` (default now) and
   * searching up to `days` calendar days ahead. A clinic that is not Active,
   * is at capacity, or has no active and available service reports
   * `acceptingVouchers: false` and an empty slot list.
   */
  app.get(
    '/providers/:address/availability',
    {
      schema: {
        tags: ['providers'],
        summary: "A clinic's service hours and next available slots",
        description:
          "Returns the clinic's normalised weekly service hours in UTC and its " +
          'next available appointment slots. Query: `from` (ISO 8601 instant, ' +
          'default now), `days` (1-30, default 7), `limit` (1-100, default 10) ' +
          'and `slotMinutes` (5-240, default 30). Slots are emitted only while ' +
          'the clinic is accepting vouchers.',
        response: { 200: providerAvailabilityResponse },
      },
      config: {
        swaggerTransform: ({ schema, url }) => ({
          schema: {
            ...schema,
            response: {
              200: z.toJSONSchema(providerAvailabilityResponse, { target: 'draft-7' }),
            },
          },
          url,
        }),
      },
    },
    async (req) => {
      const { address } = req.params as { address: string };
      const parsed = availabilityQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }
      const { from, days, limit, slotMinutes } = parsed.data;

      const provider = await providerRepository.findProviderAvailability(address);
      if (!provider) throw new ApiError(404, 'provider_not_found', 'Provider not found');

      const openVouchers = (await openVoucherCounts([address])).get(address) ?? 0;
      const belowCapacity =
        provider.capacity === null || provider.capacity === 0 || openVouchers < provider.capacity;
      const acceptingVouchers =
        provider.status === 'Active' && provider.services.length > 0 && belowCapacity;

      const metadata = providerMetadataOf({ metadata: provider.metadata });
      const serviceHours = parseServiceHours(metadata?.hours);
      const start = from === undefined ? new Date() : new Date(from);
      const nextSlots =
        acceptingVouchers && serviceHours !== null
          ? nextAvailableSlots(serviceHours, { from: start, days, limit, slotMinutes })
          : [];

      return {
        providerAddress: provider.address,
        name: provider.name,
        status: provider.status,
        timezone: 'UTC' as const,
        acceptingVouchers,
        serviceHours,
        nextAvailableSlots: nextSlots,
        services: provider.services,
      };
    },
  );

  app.get(
    '/providers/:address/services',
    {
      schema: {
        tags: ['providers'],
        summary: "A clinic's services and price list",
        // The filters are spelled out here rather than declared in
        // `schema.query`, like every other list route in this API: they are
        // parsed with `safeParse` below so a bad value answers `invalid_query`
        // in the house envelope instead of Fastify's generic `bad_request`,
        // and declaring them would make the framework validate them first.
        description:
          'Filters: `active=true` or `active=false` to take only the listed or ' +
          'only the delisted half of the catalogue (both by default), ' +
          '`sort=price` (default) or `sort=code`, and `order=asc` (default) or ' +
          '`desc`. Equal prices always order by code ascending.',
        response: {
          200: clinicServicesResponse,
        },
      },
    },
    async (req) => {
      const { address } = req.params as { address: string };
      const parsed = clinicServicesQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }
      const { active, sort, order } = parsed.data;

      const provider = await providerRepository.findProviderSummary(address);
      if (!provider) throw new ApiError(404, 'provider_not_found', 'Provider not found');

      const rows = await serviceRepository.listProviderServices(
        address,
        active === undefined ? undefined : active === 'true',
      );

      // One moment for the whole page, so two entries cannot disagree about
      // whether a schedule has taken effect.
      const now = new Date();
      const services = rows
        .map((row) => {
          const priced = formatServicePrice(row, now);
          return {
            code: row.code,
            label: row.label,
            active: row.active,
            ...priced,
            // Declared as a string because the response schema is checked on the
            // way out; `JSON.stringify` sends a Date as the same ISO instant, so
            // this route and the one that embeds the catalogue are identical.
            upcomingFrom: priced.upcomingFrom?.toISOString() ?? null,
          };
        })
        .sort((a, b) => {
          const cmp = sort === 'code' ? a.code - b.code : compareBaseUnits(a.price, b.price);
          // Tie-break on the code so equal prices keep a stable, repeatable order.
          const primary = cmp !== 0 ? cmp : a.code - b.code;
          return order === 'desc' ? -primary : primary;
        });

      return {
        providerAddress: provider.address,
        name: provider.name,
        total: services.length,
        services,
      };
    },
  );

  /**
   * A clinic's own throughput: how many vouchers it received, in what state,
   * the total value it settled, and its observed response times.
   *
   * A funder choosing between clinics wants evidence one actually delivers
   * care, and a clinic desk wants its own numbers. Amounts are summed with
   * BigInt and returned as base-unit decimal strings, like everywhere else.
   */
  app.get(
    '/providers/:address/stats',
    {
      schema: {
        tags: ['providers'],
        summary: 'Clinic throughput and response times',
        response: providerStatsResponses,
      },
      config: {
        // The global Zod transform targets OpenAPI 3.0, where nullable is a
        // keyword. This API advertises 3.1, so describe null as a schema type.
        swaggerTransform: ({ schema, url }) => ({
          schema: {
            ...schema,
            response: Object.fromEntries(
              Object.entries(providerStatsResponses).map(([status, response]) => [
                status,
                z.toJSONSchema(response, { target: 'draft-7' }),
              ]),
            ),
          },
          url,
        }),
      },
    },
    async (req) => {
      const { address } = req.params as { address: string };
      const provider = await providerRepository.findProviderSummary(address);
      if (!provider) throw new ApiError(404, 'provider_not_found', 'Provider not found');

      const [grouped, settled, timings] = await Promise.all([
        voucherRepository.countProviderVouchersByStatus(address),
        voucherRepository.listProviderSettledAmounts(address),
        voucherRepository.listProviderClaimTimes(address),
      ]);

      // Every status is present, zero included, so a client can render the
      // full breakdown without filling gaps itself.
      const byStatus: Record<string, number> = Object.fromEntries(
        VOUCHER_STATUSES.map((status) => [status, 0]),
      );
      let vouchers = 0;
      for (const row of grouped) {
        byStatus[row.status] = (byStatus[row.status] ?? 0) + row.count;
        vouchers += row.count;
      }

      const settledValue = settled
        .reduce((acc, v) => acc + BigInt(decimalString(v.amount)), 0n)
        .toString();

      // Measure each completed stage independently, including vouchers that
      // have since settled, been disputed or refunded. A missing timestamp
      // is not zero; reversed timestamps are not valid response times.
      const claimSeconds: number[] = [];
      const attestationSeconds: number[] = [];
      for (const v of timings) {
        const claimedAt = v.claimedAt!.getTime(); // guaranteed by the query
        const claim = (claimedAt - v.createdAt.getTime()) / 1000;
        if (claim >= 0) claimSeconds.push(claim);
        if (v.attestedAt !== null) {
          const attestation = (v.attestedAt.getTime() - claimedAt) / 1000;
          if (attestation >= 0) attestationSeconds.push(attestation);
        }
      }

      return {
        address: provider.address,
        name: provider.name,
        status: provider.status,
        vouchers,
        byStatus,
        settledVouchers: settled.length,
        settledValue,
        settledValueDisplay: fromBaseUnits(settledValue),
        medianClaimSeconds: median(claimSeconds),
        medianAttestationSeconds: median(attestationSeconds),
      };
    },
  );

  /**
   * Time-series view of a clinic's activity (#434): vouchers served, settled
   * value and ratings bucketed by UTC day, ISO week (Monday start) or month.
   *
   * Vouchers are bucketed on `createdAt`; ratings on `ratedAt`. Amounts and
   * counts are summed exactly with BigInt, and empty buckets are zeroed unless
   * `fill=false`. The default window is the last 30 UTC days.
   */
  app.get(
    '/providers/:address/analytics',
    {
      schema: {
        tags: ['providers'],
        summary: 'Provider analytics by day, week or month',
        description:
          'Daily, weekly or monthly aggregates of vouchers served, voucher and settled amounts, ' +
          'and ratings for one clinic. `granularity=day` (default), `week` or `month`; `days` ' +
          'sets the window (1-365, default 30); `fill=false` returns only periods with activity. ' +
          'Empty periods are zeroed with `ratings.average` null.',
      },
    },
    async (req) => {
      const { address } = req.params as { address: string };
      const parsed = analyticsQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }
      const { days, granularity, fill } = parsed.data;

      const provider = await prisma.provider.findUnique({
        where: { address },
        select: { address: true, name: true },
      });
      if (!provider) throw new ApiError(404, 'provider_not_found', 'Provider not found');

      const MS_PER_DAY = 24 * 60 * 60 * 1000;
      const now = new Date();
      const todayUtcMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
      const fromMs = todayUtcMs - (days - 1) * MS_PER_DAY;
      const toExclusiveMs = todayUtcMs + MS_PER_DAY;
      const fromDate = new Date(fromMs);
      const toExclusive = new Date(toExclusiveMs);

      const [vouchers, ratings] = await Promise.all([
        prisma.voucher.findMany({
          where: {
            providerAddress: address,
            createdAt: { gte: fromDate, lt: toExclusive },
          },
          select: { createdAt: true, amount: true, status: true },
        }),
        prisma.providerRating.findMany({
          where: {
            providerAddress: address,
            ratedAt: { gte: fromDate, lt: toExclusive },
          },
          select: { ratedAt: true, rating: true },
        }),
      ]);

      type Bucket = {
        vouchersServed: number;
        amount: bigint;
        settledVouchers: number;
        settledAmount: bigint;
        ratingCount: number;
        ratingSum: number;
      };
      const buckets = new Map<string, Bucket>();
      const bucketFor = (key: string): Bucket => {
        let bucket = buckets.get(key);
        if (!bucket) {
          bucket = {
            vouchersServed: 0,
            amount: 0n,
            settledVouchers: 0,
            settledAmount: 0n,
            ratingCount: 0,
            ratingSum: 0,
          };
          buckets.set(key, bucket);
        }
        return bucket;
      };

      const totals = {
        vouchersServed: 0,
        amount: 0n,
        settledVouchers: 0,
        settledAmount: 0n,
        ratingCount: 0,
        ratingSum: 0,
      };

      for (const voucher of vouchers) {
        const key = periodStart(utcDateString(voucher.createdAt), granularity);
        const bucket = bucketFor(key);
        const amount = BigInt(voucher.amount);
        bucket.vouchersServed += 1;
        bucket.amount += amount;
        totals.vouchersServed += 1;
        totals.amount += amount;
        if (voucher.status === 'Settled') {
          bucket.settledVouchers += 1;
          bucket.settledAmount += amount;
          totals.settledVouchers += 1;
          totals.settledAmount += amount;
        }
      }

      for (const rating of ratings) {
        const key = periodStart(utcDateString(rating.ratedAt), granularity);
        const bucket = bucketFor(key);
        bucket.ratingCount += 1;
        bucket.ratingSum += rating.rating;
        totals.ratingCount += 1;
        totals.ratingSum += rating.rating;
      }

      const series: Array<Record<string, unknown>> = [];
      let seenKey = '';
      for (let instant = fromMs; instant <= todayUtcMs; instant += MS_PER_DAY) {
        const date = new Date(instant).toISOString().slice(0, 10);
        const key = periodStart(date, granularity);
        if (key === seenKey) continue;
        seenKey = key;
        const bucket = buckets.get(key);
        if (!bucket && !fill) continue;
        const b = bucket ?? {
          vouchersServed: 0,
          amount: 0n,
          settledVouchers: 0,
          settledAmount: 0n,
          ratingCount: 0,
          ratingSum: 0,
        };
        series.push({
          date: key,
          vouchersServed: b.vouchersServed,
          amount: b.amount.toString(),
          amountDisplay: fromBaseUnits(b.amount.toString()),
          settledVouchers: b.settledVouchers,
          settledAmount: b.settledAmount.toString(),
          settledAmountDisplay: fromBaseUnits(b.settledAmount.toString()),
          ratings: {
            count: b.ratingCount,
            average: averageRating(b.ratingSum, b.ratingCount),
          },
        });
      }

      return {
        address: provider.address,
        name: provider.name,
        days,
        granularity,
        fill,
        from: fromDate.toISOString(),
        to: new Date(todayUtcMs).toISOString(),
        totals: {
          vouchersServed: totals.vouchersServed,
          amount: totals.amount.toString(),
          amountDisplay: fromBaseUnits(totals.amount.toString()),
          settledVouchers: totals.settledVouchers,
          settledAmount: totals.settledAmount.toString(),
          settledAmountDisplay: fromBaseUnits(totals.settledAmount.toString()),
          ratings: {
            count: totals.ratingCount,
            average: averageRating(totals.ratingSum, totals.ratingCount),
          },
        },
        series,
      };
    },
  );

  /**
   * Every status transition observed for a clinic, oldest first.
   *
   * A clinic suspended twice a year reads very differently from one never
   * suspended, and the current status alone cannot tell them apart.
   */
  app.get('/providers/:address/history', async (req) => {
    const { address } = req.params as { address: string };
    const provider = await providerRepository.findProviderSummary(address);
    if (!provider) throw new ApiError(404, 'provider_not_found', 'Provider not found');

    const changes = await providerRepository.listStatusChanges(address);

    return {
      address,
      history: changes.map((c) => ({
        status: c.status,
        reasonCode: c.reasonCode,
        ledger: c.ledger,
        changedAt: c.changedAt,
      })),
    };
  });

  /** Every observed price for one service, oldest first. */
  app.get('/providers/:address/services/:code/history', async (req) => {
    const { address, code } = req.params as { address: string; code: string };
    const serviceCode = Number(code);
    if (!Number.isInteger(serviceCode) || serviceCode < 0) {
      throw new ApiError(400, 'invalid_code', 'code must be a non-negative integer');
    }

    const provider = await providerRepository.findProviderSummary(address);
    if (!provider) throw new ApiError(404, 'provider_not_found', 'Provider not found');

    const changes = await serviceRepository.listPriceChanges(address, serviceCode);

    return {
      providerAddress: address,
      code: serviceCode,
      history: changes.map((c) => {
        const price = decimalString(c.price);
        return {
          price,
          priceDisplay: fromBaseUnits(price),
          ledger: c.ledger,
          changedAt: c.changedAt,
        };
      }),
    };
  });

  app.get('/countries', async (req) => {
    const query = req.query as { lang?: string };
    const language = query.lang
      ? negotiateLanguage(query.lang)
      : negotiateLanguage(req.headers['accept-language']);

    const grouped = await providerRepository.countActiveProvidersByCountry();

    const displayNames = new Intl.DisplayNames([language], { type: 'region' });
    const minCell = env.STATS_MIN_CELL;

    type CountryRow = {
      code: string;
      name: string;
      clinicCount: number | null;
      suppressed: boolean;
    };
    const rows: CountryRow[] = grouped.map((g) => {
      const { count } = g;
      const isSuppressed = minCell > 0 && count > 0 && count < minCell;
      return {
        code: g.country,
        name: displayNames.of(g.country) ?? g.country,
        clinicCount: isSuppressed ? null : count,
        suppressed: isSuppressed,
      };
    });

    // Complementary suppression: if only one entry was primarily suppressed,
    // suppress the next-smallest revealed entry as well so an operator who
    // knows the total active-provider count cannot recover the hidden value
    // by subtraction.
    if (minCell > 0) {
      const primaryCount = rows.filter((r) => r.suppressed).length;
      if (primaryCount === 1 && rows.length >= 3) {
        const revealed = rows
          .filter((r) => !r.suppressed)
          .sort((a, b) => (a.clinicCount ?? 0) - (b.clinicCount ?? 0));
        if (revealed.length > 0) {
          const smallest = revealed[0]!;
          smallest.clinicCount = null;
          smallest.suppressed = true;
        }
      }
    }

    return {
      countries: rows.sort((a, b) => a.code.localeCompare(b.code)),
    };
  });
}
