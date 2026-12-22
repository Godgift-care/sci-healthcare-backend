import { prisma } from '../db.js';
import { formatServicePrice, type ScheduledPriceRow } from './services.js';
import {
  providerMetadataErrorOf,
  providerMetadataOf,
  providerMetadataStatusOf,
  type MetadataErrorCode,
  type MetadataStatus,
  type ProviderMetadata,
} from './provider-metadata.js';

/**
 * What a receipt needs in order to name the clinic that issued it. An
 * address is what the chain records; a name is what a patient recognises.
 */
export type ProviderSummary = {
  address: string;
  name: string;
  country: string;
};

/**
 * Looks up clinic names and countries for a batch of rows in one query, so
 * a list of receipts can say "Ikeja General Clinic" instead of a 56-character
 * Stellar address.
 *
 * Same shape as `serviceLabels()` in `src/lib/services.ts`: the addresses are
 * collected first and read with a single `where in`, never one query per row.
 *
 * A row whose provider is absent from the read model simply is not in the
 * returned map. That happens when the indexer started after the clinic
 * registered, and the caller is expected to render the name as unknown
 * rather than invent one.
 */
export async function providerSummaries(
  rows: readonly { providerAddress: string }[],
): Promise<Map<string, ProviderSummary>> {
  const addresses = [...new Set(rows.map((r) => r.providerAddress))];
  if (addresses.length === 0) return new Map();

  const providers = await prisma.provider.findMany({
    where: { address: { in: addresses } },
    select: { address: true, name: true, country: true },
  });
  return new Map(providers.map((p) => [p.address, p]));
}

/** The voucher column a provider row can be resolved from. */
type ProviderAddressRow = { providerAddress: string };

/** One clinic in the shape `GET /providers/:address` serves. */
export type ProviderDetail = {
  address: string;
  name: string;
  country: string;
  status: string;
  statusReason: number | null;
  registeredAt: Date;
  /** When the indexer last wrote the clinic: the `updatedSince` watermark (#234). */
  updatedAt: Date;
  metadata: ProviderMetadata | null;
  /**
   * The metadata fetch state (#271): `pending` after a pointer is announced,
   * `ok` once a document is cached, `failed` when the last attempt was
   * rejected. Null when the clinic never published a pointer.
   */
  metadataStatus: MetadataStatus | null;
  /**
   * A short code for the last rejection (#271) — never the remote body — or
   * null when the last fetch succeeded or none has run.
   */
  metadataError: MetadataErrorCode | null;
  /**
   * The clinic's `max_outstanding` cap from the registry (`0` means
   * unlimited), or null until a `capacity_changed` event is observed.
   */
  capacity: number | null;
  /**
   * How many vouchers are open at this clinic right now: the count of
   * Funded and Claimed vouchers. With `capacity` it lets a funder see a
   * clinic is full before funding and the transaction reverts.
   */
  openVouchers: number;
  services: {
    code: number;
    label: string;
    price: string;
    priceDisplay: string;
    active: boolean;
    // The price scheduled with notice, and when it takes effect — both null
    // while nothing is pending and once a schedule has been applied (#315).
    upcomingPrice: string | null;
    upcomingFrom: Date | null;
  }[];
};

/**
 * One clinic with its whole service catalogue, inactive entries included —
 * the record `GET /providers/:address` returns.
 *
 * Shared with `?include=provider` on the voucher routes (#167), so the
 * embedded clinic is the same object the separate endpoint serves. Services
 * are ordered by code here rather than left in storage order, which makes the
 * two responses comparable and the catalogue stable between calls.
 *
 * `openVouchers` is passed in rather than read here: the detail route counts
 * one clinic and `providerDetails()` counts a whole page, and doing the count
 * per clinic inside this pure function would turn the page into an N+1.
 *
 * The price reported is whichever of `price` and the pending schedule applies
 * at `now`, because the registry makes a scheduled price current on a read and
 * publishes no event when it does (`scheduledPriceOf()`, #315).
 */
export function serialiseProviderDetail(
  p: {
    address: string;
    name: string;
    country: string;
    status: string;
    statusReason: number | null;
    registeredAt: Date;
    updatedAt: Date;
    metadata: string | null;
    metadataUri: string | null;
    metadataStatus: string | null;
    metadataError: string | null;
    capacity: number | null;
    services: readonly (ScheduledPriceRow & {
      code: number;
      label: string;
      active: boolean;
    })[];
  },
  openVouchers: number,
  now: Date = new Date(),
): ProviderDetail {
  return {
    address: p.address,
    name: p.name,
    country: p.country,
    status: p.status,
    statusReason: p.statusReason,
    registeredAt: p.registeredAt,
    metadata: providerMetadataOf(p),
    metadataStatus: providerMetadataStatusOf(p),
    metadataError: providerMetadataErrorOf(p),
    capacity: p.capacity,
    openVouchers,
    services: [...p.services]
      .sort((a, b) => a.code - b.code)
      .map((s) => ({
        code: s.code,
        label: s.label,
        ...formatServicePrice(s, now),
        active: s.active,
      })),
    updatedAt: p.updatedAt,
  };
}

/**
 * The Funded-plus-Claimed voucher count per clinic, resolved for a batch of
 * addresses in one grouped query so a provider page never becomes one count
 * per row.
 */
export async function openVoucherCounts(
  addresses: readonly string[],
): Promise<Map<string, number>> {
  if (addresses.length === 0) return new Map();
  const grouped = await prisma.voucher.groupBy({
    by: ['providerAddress'],
    where: { providerAddress: { in: [...addresses] }, status: { in: ['Funded', 'Claimed'] } },
    _count: { _all: true },
  });
  return new Map(grouped.map((g) => [g.providerAddress, g._count._all]));
}

/**
 * Resolves a page of clinics to their full records in one query (plus one for
 * the nested services Prisma batches itself), so `?include=provider` never
 * turns into a lookup per voucher row.
 *
 * An address the read model never saw registered is simply missing from the
 * map; the caller keeps the summary it already has rather than fabricating a
 * clinic.
 */
export async function providerDetails(
  rows: readonly ProviderAddressRow[],
): Promise<Map<string, ProviderDetail>> {
  const addresses = [...new Set(rows.map((r) => r.providerAddress))];
  if (addresses.length === 0) return new Map();

  const [providers, openBy] = await Promise.all([
    prisma.provider.findMany({
      where: { address: { in: addresses } },
      include: { services: true },
    }),
    openVoucherCounts(addresses),
  ]);
  return new Map(
    providers.map((p) => [p.address, serialiseProviderDetail(p, openBy.get(p.address) ?? 0)]),
  );
}
