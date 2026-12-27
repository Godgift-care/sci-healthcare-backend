import type { Prisma } from '@prisma/client';

import { prisma } from '../db.js';
import type { DecimalAmount } from '../lib/amounts.js';
import type { SortDirection } from './types.js';

/**
 * What a receipt read is narrowed to. `from` is inclusive and `to` exclusive
 * on `settledAt`, so adjacent periods never count one receipt twice.
 */
export type ReceiptFilter = {
  beneficiaryRef?: string | undefined;
  provider?: string | undefined;
  from?: Date | undefined;
  to?: Date | undefined;
};

/** The position of one receipt in `(settledAt, voucherId)` order. */
export type ReceiptPosition = { settledAt: Date; voucherId: string };

/**
 * A receipt page row (#321).
 *
 * The five columns `serialiseReceipt()` is built from, plus the beneficiary
 * reference — which only the patient view ever reads, and only when a field
 * set asks for it.
 *
 * Prisma derives the result type from the literal `true`s in a `select`, and
 * the list route computes its select from the request, so its rows are typed
 * here. The field set is what the response is checked against in
 * `sparse-fields.test.ts`, field by field, so a column the select stopped
 * naming cannot pass as an absent value.
 */
export type ReceiptPageRow = {
  voucherId: string;
  providerAddress: string;
  serviceCode: number;
  amount: DecimalAmount;
  settledAt: Date;
  beneficiaryRef?: string;
};

function receiptWhere({ beneficiaryRef, provider, from, to }: ReceiptFilter) {
  return {
    ...(beneficiaryRef ? { beneficiaryRef } : {}),
    ...(provider ? { providerAddress: provider } : {}),
    ...(from || to
      ? { settledAt: { ...(from ? { gte: from } : {}), ...(to ? { lt: to } : {}) } }
      : {}),
  } satisfies Prisma.ReceiptWhereInput;
}

/** The rows of `filter` strictly after `position` in the given order. */
function receiptsAfter(
  filter: ReceiptFilter,
  position: ReceiptPosition,
  order: SortDirection,
): Prisma.ReceiptWhereInput {
  const comparison = order === 'asc' ? 'gt' : 'lt';
  return {
    ...receiptWhere(filter),
    OR: [
      { settledAt: { [comparison]: position.settledAt } },
      { settledAt: position.settledAt, voucherId: { [comparison]: position.voucherId } },
    ],
  };
}

function receiptOrder(order: SortDirection): Prisma.ReceiptOrderByWithRelationInput[] {
  return [{ settledAt: order }, { voucherId: order }];
}

export function findReceipt(voucherId: string) {
  return prisma.receipt.findUnique({ where: { voucherId } });
}

/** One page, by keyset (`after`) or offset (`skip`), reading only `select`. */
export async function listReceipts(query: {
  filter: ReceiptFilter;
  select: Prisma.ReceiptSelect;
  order: SortDirection;
  take: number;
  after?: ReceiptPosition;
  skip?: number;
}): Promise<ReceiptPageRow[]> {
  const { filter, select, order, take, after, skip } = query;
  const rows = await prisma.receipt.findMany({
    where: after ? receiptsAfter(filter, after, order) : receiptWhere(filter),
    select,
    orderBy: receiptOrder(order),
    take,
    ...(skip === undefined ? {} : { skip }),
  });
  return rows;
}

/** One batch of full rows for an export, resuming strictly after `after`. */
export function listReceiptBatch(
  filter: ReceiptFilter,
  order: SortDirection,
  take: number,
  after?: ReceiptPosition,
) {
  return prisma.receipt.findMany({
    where: after ? receiptsAfter(filter, after, order) : receiptWhere(filter),
    orderBy: receiptOrder(order),
    take,
  });
}

export function countReceipts(filter: ReceiptFilter = {}): Promise<number> {
  return prisma.receipt.count({ where: receiptWhere(filter) });
}

/** Every matching amount, for a sum taken in BigInt by the caller. */
export function listReceiptAmounts(filter: ReceiptFilter) {
  return prisma.receipt.findMany({ where: receiptWhere(filter), select: { amount: true } });
}

/** The columns one patient's care summary is folded from (#53). */
/**
 * The settlements behind one beneficiary history page: by reference when the
 * caller asked for a beneficiary, otherwise the receipts of that funder's
 * vouchers. Oldest first (#431).
 */
export function listReceiptsForBeneficiary(
  address: string,
  byRef: boolean,
  voucherIds: readonly string[],
) {
  return prisma.receipt.findMany({
    where: byRef ? { beneficiaryRef: address } : { voucherId: { in: [...voucherIds] } },
    orderBy: { settledAt: 'asc' },
  });
}

export function listVisits(beneficiaryRef: string) {
  return prisma.receipt.findMany({
    where: { beneficiaryRef },
    select: { providerAddress: true, amount: true, settledAt: true },
  });
}

/** The most recent settlements, newest first. */
export function listLatestReceipts(take: number) {
  return prisma.receipt.findMany({ orderBy: receiptOrder('desc'), take });
}

/** When each voucher settled; `undefined` means every clinic. */
export function listSettlementTimes(providerAddresses?: string[]) {
  return prisma.receipt.findMany({
    where: providerAddresses === undefined ? {} : { providerAddress: { in: providerAddresses } },
    select: { voucherId: true, settledAt: true },
  });
}
