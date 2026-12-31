import type { Prisma } from '@prisma/client';

import { prisma } from '../db.js';
import { isPostgres } from '../lib/database.js';
import type { ScheduledPriceRow } from '../lib/services.js';
import type { SortDirection } from './types.js';

/** The orderings `GET /providers` can page through (#237). */
export const PROVIDER_SORTS = ['name', 'registered', 'country', 'updated'] as const;
export type ProviderSort = (typeof PROVIDER_SORTS)[number];

export type ProviderFilter = {
  status?: string | undefined;
  country?: string | undefined;
  /** Case-insensitive substring of the clinic name. */
  q?: string | undefined;
  /** Restrict the directory to these clinic addresses. */
  addresses?: string[] | undefined;
  /** Only clinics with this service active: a paused code is not an offering (#238). */
  serviceCode?: number | undefined;
  /** Inclusive: only clinics written at or after this instant (#234). */
  updatedSince?: Date | undefined;
};

/** The position of one clinic in a chosen ordering, for keyset paging. */
export type ProviderPosition = { value: string; address: string };

/**
 * The columns a directory row is built from (#321): everything the response
 * can carry, so a narrower read is the same shape minus what was not asked
 * for.
 *
 * Prisma derives the result type from the literal `true`s in a `select`, and
 * the directory's select is computed from the request, so the rows are typed
 * here instead. That is the contract, not a convenience: a column the response
 * promises and the select forgot shows up as a missing value, and
 * `sparse-fields.test.ts` compares every fieldable field against a full read.
 */
export type DirectoryRow = {
  address: string;
  name: string;
  country: string;
  status: string;
  statusReason?: number | null;
  registeredAt: Date;
  /** Absent on a page whose fieldset left it out, unless `sort=updated` (#234). */
  updatedAt?: Date;
  metadata: string | null;
  /** Absent on a page whose fieldset left the metadata status out (#271). */
  metadataStatus?: string | null;
  metadataError?: string | null;
  /** Absent on a page whose fieldset left `capacity` out (#321). */
  capacity?: number | null;
  /** Absent on a page whose fieldset left `services` out (#321). */
  services?: (ScheduledPriceRow & { code: number; label: string })[];
};

/** Case-insensitive on Postgres; SQLite's LIKE is already case-insensitive for ASCII. */
function nameContains(q: string): Prisma.StringFilter<'Provider'> {
  const filter: { contains: string; mode?: 'insensitive' } = { contains: q };
  // `mode` exists only in a client generated for Postgres, hence the cast.
  if (isPostgres) filter.mode = 'insensitive';
  return filter;
}

function providerWhere(filter: ProviderFilter): Prisma.ProviderWhereInput {
  const { status, country, q, addresses, serviceCode, updatedSince } = filter;
  return {
    ...(status ? { status } : {}),
    ...(country ? { country } : {}),
    ...(q ? { name: nameContains(q) } : {}),
    ...(addresses ? { address: { in: addresses } } : {}),
    ...(serviceCode === undefined
      ? {}
      : { services: { some: { code: serviceCode, active: true } } }),
    // Inclusive, like the voucher filter: asking again with the newest
    // `updatedAt` held cannot miss a write in that same millisecond (#234).
    ...(updatedSince ? { updatedAt: { gte: updatedSince } } : {}),
  };
}

/** The timestamp column behind a date sort, or null for a text sort. */
export function dateColumnOf(sort: ProviderSort): 'registeredAt' | 'updatedAt' | null {
  if (sort === 'registered') return 'registeredAt';
  if (sort === 'updated') return 'updatedAt';
  return null;
}

/** The keyset order for a provider page, always unique on `address`. */
function providerOrder(
  sort: ProviderSort,
  order: SortDirection,
): Prisma.ProviderOrderByWithRelationInput[] {
  if (sort === 'name') return [{ name: order }, { address: order }];
  if (sort === 'country') return [{ country: order }, { address: order }];
  if (sort === 'updated') return [{ updatedAt: order }, { address: order }];
  return [{ registeredAt: order }, { address: order }];
}

/**
 * The rows after a cursor for the chosen ordering. `address` is the unique
 * tie-break, so equal names, countries or registration instants page without
 * gaps or repeats.
 */
function afterProvider(
  sort: ProviderSort,
  order: SortDirection,
  { value, address }: ProviderPosition,
): Prisma.ProviderWhereInput {
  const comparison = order === 'asc' ? 'gt' : 'lt';
  const dateColumn = dateColumnOf(sort);
  const equality = dateColumn ? new Date(value) : value;
  const column = dateColumn ?? sort;
  return {
    OR: [
      { [column]: { [comparison]: equality } },
      { [column]: equality, address: { [comparison]: address } },
    ],
  };
}

/** One directory page, by keyset (`after`) or offset (`skip`). */
export async function listProviders(query: {
  filter: ProviderFilter;
  select: Prisma.ProviderSelect;
  sort: ProviderSort;
  order: SortDirection;
  take: number;
  after?: ProviderPosition;
  skip?: number;
}): Promise<DirectoryRow[]> {
  const { filter, select, sort, order, take, after, skip } = query;
  const rows = await prisma.provider.findMany({
    where: { ...providerWhere(filter), ...(after ? afterProvider(sort, order, after) : {}) },
    select,
    orderBy: providerOrder(sort, order),
    take,
    ...(skip === undefined ? {} : { skip }),
  });
  return rows;
}

/**
 * Every clinic the filters select, for a distance search (#158): coordinates
 * live in the cached metadata document, not a column, so the radius cannot be
 * applied by the database.
 */
export async function listProvidersWithMetadata(
  filter: ProviderFilter,
  select: Prisma.ProviderSelect,
): Promise<DirectoryRow[]> {
  const rows = await prisma.provider.findMany({
    where: providerWhere(filter),
    select: { ...select, metadata: true },
  });
  return rows;
}

export function countProviders(filter: ProviderFilter = {}): Promise<number> {
  return prisma.provider.count({ where: providerWhere(filter) });
}

/** One clinic with its whole catalogue. */
export function findProviderWithServices(address: string) {
  return prisma.provider.findUnique({
    where: { address },
    // Ordered by code for the same reason as the list route: physical
    // row order is not stable across updates.
    include: { services: { orderBy: { code: 'asc' } } },
  });
}

/** The identity columns, for routes that only need to name or 404 a clinic. */
export function findProviderSummary(address: string) {
  return prisma.provider.findUnique({
    where: { address },
    select: { address: true, name: true, status: true },
  });
}

/** The columns the availability endpoint derives its slots and status from (#487). */
export function findProviderAvailability(address: string) {
  return prisma.provider.findUnique({
    where: { address },
    select: {
      address: true,
      name: true,
      status: true,
      metadata: true,
      capacity: true,
      services: {
        where: { active: true, available: true },
        select: { code: true, label: true },
        orderBy: { code: 'asc' },
      },
    },
  });
}

/** What the onboarding status is derived from (#454). */
export function findProviderOnboarding(address: string) {
  return prisma.provider.findUnique({
    where: { address },
    select: {
      address: true,
      name: true,
      status: true,
      metadataUri: true,
      metadata: true,
      metadataStatus: true,
      metadataError: true,
      services: { select: { active: true } },
    },
  });
}

/** The addresses of the clinics in a country, or of one clinic if it exists. */
export async function listProviderAddresses(filter: {
  country?: string | undefined;
  address?: string | undefined;
}): Promise<string[]> {
  const rows = await prisma.provider.findMany({
    where: {
      ...(filter.country ? { country: filter.country } : {}),
      ...(filter.address ? { address: filter.address } : {}),
    },
    select: { address: true },
  });
  return rows.map((row) => row.address);
}

/** Every status transition of one clinic, oldest first. */
export function listStatusChanges(providerAddress: string) {
  return prisma.providerStatusChange.findMany({
    where: { providerAddress },
    orderBy: [{ ledger: 'asc' }, { id: 'asc' }],
  });
}

/** The most recent transitions to `Active`, newest first. */
export function listLatestVerifications(take: number) {
  return prisma.providerStatusChange.findMany({
    where: { status: 'Active' },
    orderBy: [{ changedAt: 'desc' }, { id: 'desc' }],
    take,
  });
}

/** Active clinics per country code. */
export async function countActiveProvidersByCountry(): Promise<
  { country: string; count: number }[]
> {
  const grouped = await prisma.provider.groupBy({
    by: ['country'],
    where: { status: 'Active' },
    _count: { _all: true },
  });
  return grouped.map((row) => ({ country: row.country, count: row._count._all }));
}

/** Vouchers a clinic was issued within a half-open date window, for the analytics series. */
export function listProviderVouchersInWindow(
  providerAddress: string,
  from: Date,
  toExclusive: Date,
) {
  return prisma.voucher.findMany({
    where: { providerAddress, createdAt: { gte: from, lt: toExclusive } },
    select: { createdAt: true, amount: true, status: true },
  });
}

/** Ratings left for a clinic within a half-open date window. */
export function listProviderRatingsInWindow(
  providerAddress: string,
  from: Date,
  toExclusive: Date,
) {
  return prisma.providerRating.findMany({
    where: { providerAddress, ratedAt: { gte: from, lt: toExclusive } },
    select: { ratedAt: true, rating: true },
  });
}
