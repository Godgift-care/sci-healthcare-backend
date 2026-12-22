import type { Prisma } from '@prisma/client';
import { GraphQLError } from 'graphql';

import { prisma } from '../db.js';
import { openVoucherCounts, providerDetails, serialiseProviderDetail } from '../lib/providers.js';
import { receiptsByVoucherId, type SerialisedReceipt } from '../lib/receipts.js';
import { amountBound, idOrder } from '../routes/vouchers/query.js';
import { serialisePage, type Row } from '../routes/vouchers/serialiser.js';
import { BULK_LOOKUP_MAX_IDS } from '../routes/vouchers/bulk.js';

/** The largest page any GraphQL list returns, matching the REST limit cap. */
const MAX_LIMIT = 100;

function clampLimit(limit: number | null | undefined): number {
  if (typeof limit !== 'number' || Number.isNaN(limit)) return 20;
  return Math.min(MAX_LIMIT, Math.max(1, Math.trunc(limit)));
}

function clampOffset(offset: number | null | undefined): number {
  if (typeof offset !== 'number' || Number.isNaN(offset)) return 0;
  return Math.max(0, Math.trunc(offset));
}

function iso(value: Date | null | undefined): string | null {
  return value ? value.toISOString() : null;
}

function dateBound(value: string | null | undefined, field: string): Date | undefined {
  if (value === null || value === undefined) return undefined;
  const parsed = new Date(value);
  if (Number.isNaN(parsed.getTime())) {
    throw new GraphQLError(`${field} must be a valid ISO 8601 date`, {
      extensions: { code: 'invalid_query' },
    });
  }
  return parsed;
}

function amountFilter(
  min: string | null | undefined,
  max: string | null | undefined,
): Prisma.StringFilter | undefined {
  if (!min && !max) return undefined;
  try {
    return {
      ...(min ? { gte: amountBound(min) } : {}),
      ...(max ? { lte: amountBound(max) } : {}),
    };
  } catch {
    throw new GraphQLError('minAmount and maxAmount must be integer base-unit strings', {
      extensions: { code: 'invalid_query' },
    });
  }
}

/** One serialised receipt as the schema's `Receipt` type. */
function receiptNode(receipt: SerialisedReceipt) {
  return { ...receipt, settledAt: receipt.settledAt.toISOString() };
}

/**
 * One row as the schema's `Voucher` type.
 *
 * The dates are ISO strings because GraphQL has no date scalar and the REST
 * routes already speak ISO 8601; a client should not have to learn a second
 * time format for the same record.
 */
function voucherNode(
  row: Record<string, unknown> & {
    matchedAmount?: unknown;
    createdAt: Date;
    expiresAt: Date;
    claimedAt: Date | null;
    attestedAt: Date | null;
    disputeDeadline: Date | null;
    disputeResolvedAt: Date | null;
    refundableAt: Date | null;
  },
  receipt: SerialisedReceipt | null = null,
) {
  return {
    ...row,
    createdAt: row.createdAt.toISOString(),
    expiresAt: row.expiresAt.toISOString(),
    claimedAt: iso(row.claimedAt),
    attestedAt: iso(row.attestedAt),
    disputeDeadline: iso(row.disputeDeadline),
    disputeResolvedAt: iso(row.disputeResolvedAt),
    refundableAt: iso(row.refundableAt),
    // The five flat `matched*` fields become one nested object, which is what
    // a client wants: either the desk matched this voucher or it did not.
    matched:
      row.matchedAmount === null || row.matchedAmount === undefined
        ? null
        : {
            amount: row.matchedAmount,
            amountDisplay: row.matchedAmountDisplay,
            matchedBy: row.matchedBy,
            status: row.matchedStatus,
            at: row.matchedAt,
          },
    receipt: receipt ? receiptNode(receipt) : null,
  };
}

/** One clinic row as the schema's `Provider` type. */
function providerNode(p: ReturnType<typeof serialiseProviderDetail>) {
  return {
    ...p,
    registeredAt: p.registeredAt.toISOString(),
    metadata: p.metadata === null ? null : JSON.stringify(p.metadata),
    services: p.services.map((s) => ({
      ...s,
      upcomingFrom: s.upcomingFrom ? s.upcomingFrom.toISOString() : null,
    })),
  };
}

type VoucherListArgs = {
  funder?: string | null;
  provider?: string | null;
  beneficiaryRef?: string | null;
  status?: readonly string[] | null;
  createdFrom?: string | null;
  createdTo?: string | null;
  minAmount?: string | null;
  maxAmount?: string | null;
  sort?: 'createdAt' | 'expiresAt' | 'amount' | null;
  order?: 'asc' | 'desc' | null;
  limit?: number | null;
  offset?: number | null;
};

/**
 * Applies the same filters as `GET /vouchers`.
 *
 * An empty filter set is refused for the same reason the REST route refuses
 * it: the voucher table is a record of care events, and "every voucher ever"
 * is not a query this service offers.
 */
function voucherWhere(args: VoucherListArgs): Prisma.VoucherWhereInput {
  const where: Prisma.VoucherWhereInput = {
    ...(args.funder ? { funder: args.funder } : {}),
    ...(args.provider ? { providerAddress: args.provider } : {}),
    ...(args.beneficiaryRef ? { beneficiaryRef: args.beneficiaryRef } : {}),
    ...(args.status && args.status.length > 0 ? { status: { in: [...args.status] } } : {}),
  };
  const createdFrom = dateBound(args.createdFrom, 'createdFrom');
  const createdTo = dateBound(args.createdTo, 'createdTo');
  if (createdFrom || createdTo) {
    where.createdAt = {
      ...(createdFrom ? { gte: createdFrom } : {}),
      ...(createdTo ? { lte: createdTo } : {}),
    };
  }
  const amounts = amountFilter(args.minAmount, args.maxAmount);
  if (amounts) where.amountKey = amounts;
  return where;
}

function hasVoucherFilter(args: VoucherListArgs): boolean {
  return Boolean(
    args.funder ||
    args.provider ||
    args.beneficiaryRef ||
    (args.status && args.status.length > 0) ||
    args.createdFrom ||
    args.createdTo ||
    args.minAmount ||
    args.maxAmount,
  );
}

/** Root resolvers: one function per `Query` field. */
export const rootValue = {
  async voucher(args: {
    id: string;
    includeReceipt?: boolean | null;
    includeProvider?: boolean | null;
  }) {
    const row = (await prisma.voucher.findUnique({
      where: { id: args.id },
      include: { provider: true },
    })) as unknown as Row | null;
    if (!row) return null;

    const needsProvider = args.includeProvider === true;
    const [page, receipt, providers] = await Promise.all([
      serialisePage([row], new Set(needsProvider ? ['provider'] : []), null),
      args.includeReceipt === true
        ? receiptsByVoucherId([row.id]).then((map) => map.get(row.id) ?? null)
        : Promise.resolve(null),
      needsProvider ? providerDetails([row]) : Promise.resolve(null),
    ]);
    const base = page[0]!;
    const withProvider =
      providers && base.provider
        ? {
            ...base,
            provider: {
              address: base.provider.address,
              name: base.provider.name,
              country: base.provider.country,
            },
          }
        : base;
    return voucherNode(withProvider, receipt);
  },

  async vouchers(args: VoucherListArgs) {
    if (!hasVoucherFilter(args)) {
      throw new GraphQLError(
        'Provide at least one of: funder, provider, beneficiaryRef, status, createdFrom, createdTo, minAmount, maxAmount',
        { extensions: { code: 'filter_required' } },
      );
    }
    const limit = clampLimit(args.limit);
    const offset = clampOffset(args.offset);
    const sort = args.sort ?? 'createdAt';
    const order = args.order ?? 'desc';
    const where = voucherWhere(args);
    const primary =
      sort === 'createdAt'
        ? { createdAt: order }
        : sort === 'expiresAt'
          ? { expiresAt: order }
          : { amountKey: order };

    const [rows, total] = await Promise.all([
      prisma.voucher.findMany({
        where,
        include: { provider: true },
        orderBy: [primary, ...idOrder(order)],
        take: limit,
        skip: offset,
      }),
      prisma.voucher.count({ where }),
    ]);
    const page = await serialisePage(rows, new Set(), null);
    return { total, limit, offset, vouchers: page.map((v) => voucherNode(v as never)) };
  },

  async vouchersByIds(args: { ids: readonly string[] }) {
    // Same bound as POST /vouchers/bulk (#432): the GraphQL field exists to
    // replace the same round trips, so it cannot be a wider query.
    if (args.ids.length === 0 || args.ids.length > BULK_LOOKUP_MAX_IDS) {
      throw new GraphQLError(`ids must contain between 1 and ${BULK_LOOKUP_MAX_IDS} values`, {
        extensions: { code: 'invalid_query' },
      });
    }
    const ids = [...new Set(args.ids)];
    const rows = (await prisma.voucher.findMany({
      where: { id: { in: ids } },
      include: { provider: true },
    })) as unknown as Row[];
    if (rows.length === 0) return args.ids.map(() => null);

    const page = await serialisePage(rows, new Set(), null);
    const byId = new Map(page.map((v) => [v.id, voucherNode(v as never)]));
    return args.ids.map((id) => byId.get(id) ?? null);
  },

  async provider(args: { address: string }) {
    const p = await prisma.provider.findUnique({
      where: { address: args.address },
      include: { services: true },
    });
    if (!p) return null;
    const openBy = await openVoucherCounts([p.address]);
    return providerNode(serialiseProviderDetail(p, openBy.get(p.address) ?? 0));
  },

  async providers(args: {
    country?: string | null;
    status?: string | null;
    q?: string | null;
    limit?: number | null;
    offset?: number | null;
  }) {
    const limit = clampLimit(args.limit);
    const offset = clampOffset(args.offset);
    const where: Prisma.ProviderWhereInput = {
      ...(args.country ? { country: args.country.toUpperCase() } : {}),
      ...(args.status ? { status: args.status } : {}),
      ...(args.q
        ? {
            OR: [
              { name: { contains: args.q } },
              { address: { contains: args.q } },
              { country: { contains: args.q.toUpperCase() } },
            ],
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      prisma.provider.findMany({
        where,
        include: { services: true },
        orderBy: { registeredAt: 'desc' },
        take: limit,
        skip: offset,
      }),
      prisma.provider.count({ where }),
    ]);
    const openBy = await openVoucherCounts(rows.map((p) => p.address));
    return {
      total,
      limit,
      offset,
      providers: rows.map((p) =>
        providerNode(serialiseProviderDetail(p, openBy.get(p.address) ?? 0)),
      ),
    };
  },

  async receipt(args: { voucherId: string }) {
    const receipts = await receiptsByVoucherId([args.voucherId]);
    const receipt = receipts.get(args.voucherId);
    return receipt ? receiptNode(receipt) : null;
  },

  async receipts(args: {
    provider: string;
    from?: string | null;
    to?: string | null;
    limit?: number | null;
    offset?: number | null;
  }) {
    const limit = clampLimit(args.limit);
    const offset = clampOffset(args.offset);
    const from = dateBound(args.from, 'from');
    const to = dateBound(args.to, 'to');
    if (from && to && from.getTime() > to.getTime()) {
      throw new GraphQLError('from must not be later than to', {
        extensions: { code: 'invalid_query' },
      });
    }
    const where: Prisma.ReceiptWhereInput = {
      providerAddress: args.provider,
      ...(from || to
        ? {
            settledAt: {
              ...(from ? { gte: from } : {}),
              ...(to ? { lt: to } : {}),
            },
          }
        : {}),
    };

    const [rows, total] = await Promise.all([
      prisma.receipt.findMany({
        where,
        orderBy: [{ settledAt: 'desc' }, { voucherId: 'desc' }],
        take: limit,
        skip: offset,
      }),
      prisma.receipt.count({ where }),
    ]);
    // One batched read picks the clinic names and service labels for the
    // whole page, exactly as the REST list does.
    const receipts = await receiptsByVoucherId(rows.map((r) => r.voucherId));
    return {
      total,
      limit,
      offset,
      receipts: rows.flatMap((r) => {
        const receipt = receipts.get(r.voucherId);
        return receipt ? [receiptNode(receipt)] : [];
      }),
    };
  },

  async deployments() {
    return prisma.deployment.findMany({
      select: { type: true, contractId: true, fromLedger: true, toLedger: true },
      orderBy: [{ type: 'asc' }, { fromLedger: 'asc' }],
    });
  },
};
