import type { Prisma } from '@prisma/client';

import { prisma } from '../db.js';
import { AMOUNT_KEY_WIDTH, amountKey, type DecimalAmount } from '../lib/amounts.js';
import { voucherSeq } from '../lib/voucher-seq.js';
import type { SortDirection } from './types.js';

export type VoucherFilter = {
  funder?: string | undefined;
  provider?: string | undefined;
  beneficiaryRef?: string | undefined;
  serviceCode?: number | undefined;
  status?: readonly string[] | undefined;
  createdFrom?: Date | undefined;
  createdTo?: Date | undefined;
  /** Inclusive bounds, in base units. */
  minAmount?: string | undefined;
  maxAmount?: string | undefined;
  /** The attester that signed the voucher off (#232). */
  attester?: string | undefined;
  disputeOutcome?: string | undefined;
  disputeReason?: number | undefined;
  /** Inclusive: only rows written at or after this instant (#234). */
  updatedSince?: Date | undefined;
};

/** The orderings `GET /vouchers` can page through; `updated` is #234. */
export const VOUCHER_SORTS = ['createdAt', 'expiresAt', 'amount', 'updated'] as const;
export type VoucherSort = (typeof VOUCHER_SORTS)[number];

/** The position of one voucher in newest-first order, for keyset paging. */
export type VoucherPosition = { createdAt: Date; id: string };

/** The position of one voucher in any ordering: its sort value and its id. */
export type SortedVoucherPosition = { value: Date | string; id: string };

/**
 * A voucher as the list routes read it (#321).
 *
 * Prisma takes the result type from the literal `true`s in a `select`, and the
 * list route computes its select from the request, so its rows are typed here.
 */
export type VoucherRow = {
  id: string;
  funder: string;
  beneficiaryRef: string;
  serviceCode: number;
  amount: DecimalAmount;
  status: string;
  createdAt: Date;
  expiresAt: Date;
  claimedAt: Date | null;
  claimedWithProof: boolean | null;
  attestedAt: Date | null;
  attestedBy: string | null;
  disputeDeadline: Date | null;
  /** The window the funder chose at funding time; null until read (#319). */
  disputeWindowSecs: number | null;
  /** SHA-256 the clinic must reveal to claim; null unless presence-gated (#319). */
  presenceCommitment: string | null;
  disputeReason: number | null;
  disputeResolvedAt: Date | null;
  disputeResolvedBy: string | null;
  disputeOutcome: string | null;
  settledNet: DecimalAmount | null;
  settledFee: DecimalAmount | null;
  /** Absent on a page whose fieldset left it out, unless `sort=updated` (#234). */
  updatedAt?: Date;
  providerAddress: string;
  /** Absent on a page whose fieldset left `provider` out (#321). */
  provider?: { name: string; country: string };
};

/**
 * A minAmount/maxAmount bound as an `amountKey`. A bound wider than any i128
 * is clamped to all nines, which is above every stored key: as a minimum it
 * matches nothing and as a maximum it matches everything, as it would
 * numerically. Leading zeros are dropped first so `007` means 7.
 */
export function amountBound(base: string): string {
  const canonical = BigInt(base).toString();
  return canonical.length > AMOUNT_KEY_WIDTH ? '9'.repeat(AMOUNT_KEY_WIDTH) : amountKey(canonical);
}

function voucherWhere(filter: VoucherFilter): Prisma.VoucherWhereInput {
  const { funder, provider, beneficiaryRef, serviceCode, status } = filter;
  const { createdFrom, createdTo, minAmount, maxAmount } = filter;
  const { attester, disputeOutcome, disputeReason, updatedSince } = filter;
  return {
    ...(funder ? { funder } : {}),
    ...(provider ? { providerAddress: provider } : {}),
    ...(beneficiaryRef ? { beneficiaryRef } : {}),
    ...(serviceCode !== undefined ? { serviceCode } : {}),
    ...(status ? { status: { in: [...status] } } : {}),
    ...(createdFrom || createdTo
      ? {
          createdAt: {
            ...(createdFrom ? { gte: createdFrom } : {}),
            ...(createdTo ? { lte: createdTo } : {}),
          },
        }
      : {}),
    ...(minAmount || maxAmount
      ? {
          amountKey: {
            ...(minAmount ? { gte: amountBound(minAmount) } : {}),
            ...(maxAmount ? { lte: amountBound(maxAmount) } : {}),
          },
        }
      : {}),
    ...(attester ? { attestedBy: attester } : {}),
    ...(disputeOutcome ? { disputeOutcome } : {}),
    ...(disputeReason === undefined ? {} : { disputeReason }),
    // Inclusive, so a mirror that asks again with the newest `updatedAt` it
    // holds cannot miss a row written later in that same millisecond.
    ...(updatedSince ? { updatedAt: { gte: updatedSince } } : {}),
  };
}

/**
 * The id part of an order-by: `seq` (the numeric voucher id) first, then the
 * string `id` as the final tie-break (#61).
 *
 * Sorting by `id` alone is lexicographic and puts voucher 10 before voucher 9.
 * `seq` is that same value as a number. Rows with no seq — a locally-authored
 * fixture id like `bulk-0001`, which has nothing numeric to mirror — sort last
 * in both directions, so the total order stays deterministic and no row can
 * fall between two pages.
 */
export function idOrder(order: SortDirection): Prisma.VoucherOrderByWithRelationInput[] {
  return [{ seq: { sort: order, nulls: 'last' } }, { id: order }];
}

/** The sort column's part of an order-by. */
function voucherOrder(
  sort: VoucherSort,
  order: SortDirection,
): Prisma.VoucherOrderByWithRelationInput {
  if (sort === 'createdAt') return { createdAt: order };
  return sort === 'expiresAt' ? { expiresAt: order } : { amountKey: order };
}

/** The column a voucher sort orders by; amounts sort by their padded key (#96). */
const sortColumn = (sort: VoucherSort) => (sort === 'amount' ? 'amountKey' : sort);

/**
 * The rows strictly after `position` in `(sort column, seq, id)`, in `order`.
 *
 * `seq` is the numeric voucher id — ordering by the `id` string would put
 * voucher 10 before voucher 9 (#61). A keyset predicate has to compare the
 * columns it orders by, so the cursor row's own `seq` is read here: one lookup
 * by primary key, exact even for a row whose `seq` is null because its id was
 * hand-written (`bulk-0001`) rather than indexed off the chain.
 */
async function afterVoucher(
  { value, id }: SortedVoucherPosition,
  sort: VoucherSort,
  order: SortDirection,
): Promise<Prisma.VoucherWhereInput> {
  const cursorRow = await prisma.voucher.findUnique({ where: { id }, select: { seq: true } });
  // A cursor can outlive its row (a rebuilt read model, a pruned fixture):
  // then the id's own numeric value is all there is to go on.
  const cursorSeq = cursorRow ? cursorRow.seq : voucherSeq(id);
  const column = sortColumn(sort);
  const past = (bound: Date | string | bigint) =>
    order === 'desc' ? { lt: bound } : { gt: bound };
  const boundaries =
    cursorSeq === null
      ? [
          { [column]: past(value) },
          // The cursor row is in the unnumbered tail, which is ordered by id,
          // so the boundary is an id comparison.
          { [column]: value, seq: null, id: past(id) },
        ]
      : [
          { [column]: past(value) },
          { [column]: value, seq: past(cursorSeq) },
          // Same numeric id, different string id — only reachable for ids that
          // differ in form alone (`9` and `09`). Listed so the predicate
          // matches the `id` tie-break of the order exactly.
          { [column]: value, seq: cursorSeq, id: past(id) },
          // Rows with no seq sort after every numbered one.
          { [column]: value, seq: null },
        ];
  // The computed key widens the literal, so TypeScript cannot check it.
  return { OR: boundaries as Prisma.VoucherWhereInput[] };
}

/**
 * One keyset page: the rows strictly after `after`. Newest first unless `sort`
 * and `order` name another ordering, with the position's `value` in it (#424).
 */
export async function listVouchersAfter(
  query: {
    filter: VoucherFilter;
    select: Prisma.VoucherSelect;
    take: number;
  } & (
    | { after: VoucherPosition; sort?: undefined; order?: undefined }
    | { after: SortedVoucherPosition; sort: VoucherSort; order: SortDirection }
  ),
): Promise<VoucherRow[]> {
  const { filter, select, take, sort = 'createdAt', order = 'desc' } = query;
  const { after } = query;
  const position = 'value' in after ? after : { value: after.createdAt, id: after.id };
  const rows = await prisma.voucher.findMany({
    where: { ...voucherWhere(filter), ...(await afterVoucher(position, sort, order)) },
    select,
    orderBy: [voucherOrder(sort, order), ...idOrder(order)],
    take,
  });
  return rows;
}

/**
 * The rows for a known set of voucher ids (#235), ordered by id (numeric
 * voucher sequence first, as elsewhere in this repository). Unknown ids are
 * ignored and no row is repeated.
 */
export async function listVouchersByIds(
  ids: readonly string[],
  select: Prisma.VoucherSelect,
  filter: VoucherFilter = {},
): Promise<VoucherRow[]> {
  if (ids.length === 0) return [];
  return prisma.voucher.findMany({
    where: { ...voucherWhere(filter), id: { in: [...ids] } },
    select,
    orderBy: idOrder('asc'),
  });
}

/** Full rows with their provider for a known set of voucher ids (bulk lookup). */
export function listVouchersWithProviderByIds(ids: readonly string[]) {
  return prisma.voucher.findMany({
    where: { id: { in: [...ids] } },
    include: { provider: true },
  });
}

/**
 * One offset page, filtered and ordered entirely in the database. Amount sorts
 * and bands use `amountKey`, the zero-padded amount, whose string order is
 * numeric order (#96): `amount` itself is an i128 string, and "9" sorts after
 * "10".
 */
export async function listVouchers(query: {
  filter: VoucherFilter;
  select: Prisma.VoucherSelect;
  /** `updated` has its own keyset: see `listVouchersByUpdate()`. */
  sort: Exclude<VoucherSort, 'updated'>;
  order: SortDirection;
  take: number;
  skip: number;
}): Promise<VoucherRow[]> {
  const { filter, select, sort, order, take, skip } = query;
  const rows = await prisma.voucher.findMany({
    where: voucherWhere(filter),
    select,
    orderBy: [voucherOrder(sort, order), ...idOrder(order)],
    take,
    skip,
  });
  return rows;
}

/**
 * One page of `sort=updated` (#234), by keyset (`after`) or offset (`skip`),
 * ordered by last write and then the primary key.
 *
 * Many rows share one `updatedAt` — a replayed ledger page writes dozens in
 * the same millisecond — so the timestamp alone would let a page boundary
 * fall inside a tie and skip or repeat rows. `id` is unique, so the pair is a
 * total order, and the keyset predicate compares exactly those two columns.
 * The string id is enough here: this order is about finding every change once,
 * not about reading voucher 9 before voucher 10.
 */
export async function listVouchersByUpdate(query: {
  filter: VoucherFilter;
  select: Prisma.VoucherSelect;
  order: SortDirection;
  take: number;
  after?: { updatedAt: Date; id: string } | undefined;
  skip?: number;
}): Promise<VoucherRow[]> {
  const { filter, select, order, take, after, skip } = query;
  const comparison = order === 'asc' ? 'gt' : 'lt';
  const keyset: Prisma.VoucherWhereInput = after
    ? {
        OR: [
          { updatedAt: { [comparison]: after.updatedAt } },
          { updatedAt: after.updatedAt, id: { [comparison]: after.id } },
        ],
      }
    : {};
  const rows = await prisma.voucher.findMany({
    where: { ...voucherWhere(filter), ...keyset },
    select,
    orderBy: [{ updatedAt: order }, { id: order }],
    take,
    ...(skip === undefined ? {} : { skip }),
  });
  return rows;
}

export function countVouchers(filter: VoucherFilter = {}): Promise<number> {
  return prisma.voucher.count({ where: voucherWhere(filter) });
}

/** Every matching voucher with its clinic, soonest to expire first. */
export function listVouchersByExpiry(filter: VoucherFilter) {
  return prisma.voucher.findMany({
    where: voucherWhere(filter),
    include: { provider: true },
    orderBy: [{ expiresAt: 'asc' }, ...idOrder('asc')],
  });
}

/**
 * One batch of full rows for an export, in numeric id order (#61), resuming
 * after the voucher `afterId`. The string id is the final tie-break, so a
 * batch boundary always lands on a deterministic total order.
 */
/**
 * Every voucher of one beneficiary reference, or everything one account
 * funded, oldest first, with the clinic name the history rows display (#431).
 */
export function listVouchersForBeneficiary(address: string, byRef: boolean) {
  return prisma.voucher.findMany({
    where: byRef ? { beneficiaryRef: address } : { funder: address },
    include: { provider: { select: { name: true } } },
    orderBy: { createdAt: 'asc' },
  });
}

export function listVoucherBatch(filter: VoucherFilter, take: number, afterId?: string) {
  return prisma.voucher.findMany({
    where: voucherWhere(filter),
    include: { provider: true },
    orderBy: idOrder('asc'),
    take,
    ...(afterId === undefined ? {} : { cursor: { id: afterId }, skip: 1 }),
  });
}

export function findVoucherWithProvider(id: string) {
  return prisma.voucher.findUnique({ where: { id }, include: { provider: true } });
}

/** Whether the read model holds this voucher. */
export async function voucherExists(id: string): Promise<boolean> {
  return (await prisma.voucher.findUnique({ where: { id }, select: { id: true } })) !== null;
}

/** The clinic a voucher belongs to, or null when there is no such voucher. */
export async function findVoucherProvider(id: string): Promise<string | null> {
  const row = await prisma.voucher.findUnique({
    where: { id },
    select: { providerAddress: true },
  });
  return row?.providerAddress ?? null;
}

export async function listVoucherIds(providerAddress: string): Promise<string[]> {
  const rows = await prisma.voucher.findMany({
    where: { providerAddress },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

/** The status and amount of every voucher one address funded (#246). */
export function listFundedAmounts(funder: string) {
  return prisma.voucher.findMany({
    where: { funder },
    select: { status: true, amount: true },
  });
}

/** What the most-funded-services ranking is folded from. */
export function listServiceAmounts() {
  return prisma.voucher.findMany({
    select: { serviceCode: true, providerAddress: true, amount: true },
  });
}

/** Every voucher per status; a status with none is absent. */
export async function countVouchersByStatus(): Promise<{ status: string; count: number }[]> {
  const grouped = await prisma.voucher.groupBy({
    by: ['status'],
    _count: { _all: true },
  });
  return grouped.map((row) => ({ status: row.status, count: row._count._all }));
}

/** One clinic's vouchers per status; a status it has none in is absent. */
export async function countProviderVouchersByStatus(
  providerAddress: string,
): Promise<{ status: string; count: number }[]> {
  const grouped = await prisma.voucher.groupBy({
    by: ['status'],
    where: { providerAddress },
    _count: { _all: true },
  });
  return grouped.map((row) => ({ status: row.status, count: row._count._all }));
}

export function listProviderSettledAmounts(providerAddress: string) {
  return prisma.voucher.findMany({
    where: { providerAddress, status: 'Settled' },
    select: { amount: true },
  });
}

/** The stage timestamps of every voucher a clinic has claimed. */
export function listProviderClaimTimes(providerAddress: string) {
  return prisma.voucher.findMany({
    where: { providerAddress, claimedAt: { not: null } },
    select: { createdAt: true, claimedAt: true, attestedAt: true },
  });
}

/** How many vouchers each attester has confirmed; an attester with none is absent. */
export async function countAttestationsByAttester(
  addresses: string[],
): Promise<Map<string, number>> {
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

export function countAttestations(attestedBy: string): Promise<number> {
  return prisma.voucher.count({ where: { attestedBy } });
}

/** Vouchers an attester signed that were ever disputed, resolved ones included (#169). */
export function countDisputedAttestations(attestedBy: string): Promise<number> {
  return prisma.voucher.count({
    where: {
      attestedBy,
      OR: [
        { status: 'Disputed' },
        { disputeReason: { not: null } },
        { disputeOutcome: { not: null } },
      ],
    },
  });
}

/** Claim and attestation instants for one attester's timed confirmations. */
export function listAttestationTimes(attestedBy: string) {
  return prisma.voucher.findMany({
    where: { attestedBy, claimedAt: { not: null }, attestedAt: { not: null } },
    select: { claimedAt: true, attestedAt: true },
  });
}
