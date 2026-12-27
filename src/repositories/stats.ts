import type { Prisma } from '@prisma/client';

import { prisma } from '../db.js';
import { decimalString } from '../lib/amounts.js';
import { isPostgres } from '../lib/database.js';

/** A status that can only have been reached after attestation. */
const ATTESTED_STATUSES = ['Attested', 'Settled', 'Disputed'] as const;

/** Settled-voucher totals for `GET /stats` (issue #60). */
export type SettledTotals = {
  settledVouchers: number;
  settledValue: string;
  feesCollected: string;
};

/**
 * Count and summed base units of settled vouchers, in exact i128 strings.
 *
 * On Postgres the sums are computed **in SQL** (#60): `SUM(x::numeric)` is
 * arbitrary-precision, so it is exact for every amount the chain can
 * produce, and the route stops fetching every settled voucher just to add
 * them up in JavaScript — the scaling problem the issue names. The columns
 * are `NUMERIC(39,0)` since migration
 * `20261119000001_amount_numeric_to_decimal` (#273); the `::numeric` cast is
 * a no-op there and keeps the query valid on a not-yet-migrated `text` column.
 *
 * On SQLite the BigInt pass stays: SQLite's arithmetic caps integers at
 * 2^63-1 and promotes larger sums to float64, so a SQL sum there would be
 * inexact for exactly the values these columns exist to hold ("i128 as
 * strings, never numbers"). Dropping this branch is the maintainers' call
 * once dev/test run on Postgres (issue #14); see
 * `docs/amount-numeric-migration-plan.md`.
 */
export async function settledTotals(): Promise<SettledTotals> {
  if (isPostgres) {
    const [row] = await prisma.$queryRaw<SettledTotals[]>`
      SELECT
        COUNT(*)::int AS "settledVouchers",
        COALESCE(SUM("amount"::numeric), 0)::text AS "settledValue",
        COALESCE(SUM("settledFee"::numeric), 0)::text AS "feesCollected"
      FROM "Voucher"
      WHERE "status" = 'Settled'`;
    // An aggregate SELECT without GROUP BY returns exactly one row. If the
    // driver ever says otherwise, that is a bug in this query or the
    // connection; fail loud rather than serve a fabricated zero.
    if (!row) throw new Error('settledTotals: Postgres aggregate returned no row');
    return row;
  }

  const settled = await prisma.voucher.findMany({
    where: { status: 'Settled' },
    select: { amount: true, settledFee: true },
  });
  return {
    settledVouchers: settled.length,
    settledValue: settled.reduce((acc, v) => acc + BigInt(decimalString(v.amount)), 0n).toString(),
    // #52: what the protocol has earned, in the same exact i128 base-unit
    // string as every other amount. Summed with BigInt because settled fees
    // can exceed Number.MAX_SAFE_INTEGER; a settled voucher from before the
    // fee column existed carries no fee and contributes nothing.
    feesCollected: settled
      .reduce((acc, v) => acc + BigInt(decimalString(v.settledFee ?? '0')), 0n)
      .toString(),
  };
}

/**
 * Exact sum of every voucher amount, in base units (#456). Postgres sums in
 * SQL so the value stays exact at the top of i128; SQLite uses BigInt for the
 * same reason as `settledTotals` (issue #60).
 */
export async function totalVoucherValue(): Promise<string> {
  if (isPostgres) {
    const [row] = await prisma.$queryRaw<{ totalValue: string }[]>`
      SELECT COALESCE(SUM("amount"::numeric), 0)::text AS "totalValue"
      FROM "Voucher"`;
    if (!row) throw new Error('totalVoucherValue: Postgres aggregate returned no row');
    return row.totalValue;
  }

  const vouchers = await prisma.voucher.findMany({ select: { amount: true } });
  return vouchers
    .reduce((acc, voucher) => acc + BigInt(decimalString(voucher.amount)), 0n)
    .toString();
}

export function countFaucetDrips(): Promise<number> {
  return prisma.faucetDrip.count();
}

/**
 * Distinct wallets, which is the figure worth reporting: one person pressing
 * the faucet button four times is not four people.
 */
export async function countFaucetWallets(): Promise<number> {
  return (await prisma.faucetDrip.groupBy({ by: ['wallet'] })).length;
}

/**
 * Vouchers that were ever disputed: the contract moved them to `Disputed` or
 * recorded a reason code. The status alone would stop counting one once a
 * resolution moved it on to `Settled` or `Refunded` (#245).
 */
export function countDisputedVouchers(): Promise<number> {
  const where: Prisma.VoucherWhereInput = {
    OR: [{ status: 'Disputed' }, { disputeReason: { not: null } }],
  };
  return prisma.voucher.count({ where });
}

/**
 * Vouchers that reached attestation. `attestedAt` is the normal signal; a row
 * whose projection predates it but whose status is past attestation counts too.
 */
export function countAttestedVouchers(): Promise<number> {
  const where: Prisma.VoucherWhereInput = {
    OR: [{ attestedAt: { not: null } }, { status: { in: [...ATTESTED_STATUSES] } }],
  };
  return prisma.voucher.count({ where });
}

/** Disputed vouchers per contract reason code. */
export async function countDisputesByReason(): Promise<Record<string, number>> {
  const grouped = await prisma.voucher.groupBy({
    by: ['disputeReason'],
    where: { disputeReason: { not: null } },
    _count: { _all: true },
  });
  return Object.fromEntries(grouped.map((row) => [String(row.disputeReason), row._count._all]));
}

/** Resolved disputes per outcome; an outcome never reached is absent. */
export async function countDisputesByOutcome(): Promise<Record<string, number>> {
  const grouped = await prisma.voucher.groupBy({
    by: ['disputeOutcome'],
    where: { disputeOutcome: { not: null } },
    _count: { _all: true },
  });
  return Object.fromEntries(grouped.map((row) => [String(row.disputeOutcome), row._count._all]));
}

export function listDisputeResolutionTimes() {
  return prisma.voucher.findMany({
    where: { disputeResolvedAt: { not: null } },
    select: { createdAt: true, attestedAt: true, disputeResolvedAt: true },
  });
}

/** The stage timestamps the funnel is built from; `undefined` means every clinic. */
export function listVoucherStageTimes(providerAddresses?: string[]) {
  return prisma.voucher.findMany({
    where: providerAddresses === undefined ? {} : { providerAddress: { in: providerAddresses } },
    select: { id: true, createdAt: true, claimedAt: true, attestedAt: true },
  });
}

/** The daily rollup between two `YYYY-MM-DD` dates, both inclusive. */
export function listDailyStats(from: string, to: string) {
  return prisma.dailyStat.findMany({
    where: { date: { gte: from, lte: to } },
    orderBy: { date: 'asc' },
  });
}
