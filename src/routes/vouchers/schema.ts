import { z } from 'zod';

import { isValidRef } from '../../lib/beneficiary.js';
import { countParam, cursorParam, limitParam } from '../../lib/cursor.js';
import { accountAddress } from '../../lib/stellar-address.js';
import { VOUCHER_SORTS, type VoucherSort } from '../../repositories/vouchers.js';

export const STATUSES = [
  'Funded',
  'Claimed',
  'Attested',
  'Settled',
  'Disputed',
  'Refunded',
] as const;

/**
 * The five response fields the matching desk puts on a voucher (#317).
 *
 * One list, used both as the `?fields=` allow-list entries and as the keys of
 * the derived-column map below, so a field cannot be added to the response
 * without telling `columnSelect` that it is not a `Voucher` column.
 */
export const MATCH_FIELDS = [
  'matchedAmount',
  'matchedAmountDisplay',
  'matchedBy',
  'matchStatus',
  'matchedAt',
] as const;

/** Top-level keys `serialise()` emits: the allow-list for `?fields=` (#166). */
export const VOUCHER_FIELDS = [
  'id',
  'funder',
  'beneficiaryRef',
  'provider',
  'serviceCode',
  'serviceLabel',
  'amount',
  'amountDisplay',
  // What the matching desk put against this voucher, if anything (#317).
  ...MATCH_FIELDS,
  'status',
  'createdAt',
  'expiresAt',
  'claimedAt',
  'claimedWithProof',
  'attestedAt',
  'attestedBy',
  'disputeDeadline',
  'disputeWindowSecs',
  'presenceCommitment',
  'disputeReason',
  'disputeResolvedAt',
  'disputeResolvedBy',
  'disputeOutcome',
  'settledNet',
  'settledFee',
  // When the indexer last wrote this row: the watermark for `updatedSince` (#234).
  'updatedAt',
  'refundableAt',
  'isSettleable',
  'isRefundable',
  // Only present with `?include=receipt` (#167).
  'receipt',
] as const;

/** Related records a voucher response can embed (#167). */
export type Include = 'receipt' | 'provider';

const INCLUDABLE = ['receipt', 'provider'] as const;

/**
 * `?include=receipt,provider` — the related-record counterpart of `?fields=`.
 *
 * An empty value means "embed nothing", exactly as `?fields=` means "project
 * nothing" — an unpassed or empty parameter leaves the response as it was
 * before this feature. An unknown name is a 400, so a typo can never look
 * like a successful empty embed.
 */
const includeParam = z
  .string()
  .max(64)
  .transform((raw) =>
    raw
      .split(',')
      .map((name) => name.trim())
      .filter((name) => name !== ''),
  )
  .pipe(z.array(z.enum(INCLUDABLE)))
  .optional();

/** Amounts are i128 base units carried as decimal strings. */
const BASE_UNITS = /^\d+$/;

/**
 * How a dispute ended, as the indexer writes it from `dispute_resolved`
 * (#233): `Funder` when the funder was refunded, `Provider` when the clinic
 * was paid. Any other value is a 400 rather than a quietly empty page.
 */
export const DISPUTE_OUTCOMES = ['Funder', 'Provider'] as const;

/**
 * The direction a list is walked in when `order` is not given. A sync walks
 * changes oldest first, so a client can stop at any page and resume (#234);
 * every other sort keeps the historical newest-first default.
 */
export function voucherOrder(sort: VoucherSort, order: 'asc' | 'desc' | undefined): 'asc' | 'desc' {
  return order ?? (sort === 'updated' ? 'asc' : 'desc');
}

/** Maximum number of voucher ids one `GET /vouchers?ids=` request may look up. */
export const MAX_BATCH_IDS = 50;

/**
 * `?ids=1,2,3` — a known set of voucher ids to fetch in one request (#235).
 *
 * Ids are trimmed, blanks dropped and duplicates removed while the first
 * occurrence order is kept. More than 50 ids is a 400 rather than a query that
 * grows without bound. Unknown ids are simply absent from the result.
 */
const idsParam = z
  .string()
  .max(4096)
  .transform((raw) => {
    const seen = new Set<string>();
    const ids: string[] = [];
    for (const part of raw.split(',')) {
      const id = part.trim();
      if (id === '' || seen.has(id)) continue;
      seen.add(id);
      ids.push(id);
    }
    return ids;
  })
  .pipe(z.array(z.string().min(1).max(128)).min(1).max(MAX_BATCH_IDS));

const statusList = z
  .string()
  .max(256)
  .transform((s) => s.split(',').map((x) => x.trim()))
  .pipe(z.array(z.enum(STATUSES)).min(1));

/**
 * A service code is an integer query parameter. Kept as a digit string before
 * conversion so an empty or fractional value cannot coerce to a number.
 */
const serviceCodeParam = z
  .string()
  .regex(/^\d+$/, 'must be a non-negative integer')
  .transform((value) => Number(value))
  .pipe(z.number().int().min(0).max(2_147_483_647))
  .optional();

export const listQuery = z
  .object({
    funder: accountAddress.optional(),
    provider: accountAddress.optional(),
    beneficiaryRef: z.string().max(64).refine(isValidRef, 'must be 64 hex characters').optional(),
    ids: idsParam.optional(),
    serviceCode: serviceCodeParam,
    status: statusList.optional(),
    createdFrom: z.string().max(64).datetime({ offset: true }).optional(),
    createdTo: z.string().max(64).datetime({ offset: true }).optional(),
    minAmount: z
      .string()
      .max(64)
      .regex(BASE_UNITS, 'must be base units as an integer string')
      .optional(),
    maxAmount: z
      .string()
      .max(64)
      .regex(BASE_UNITS, 'must be base units as an integer string')
      .optional(),
    // The attester that signed the voucher off (#232), checksum-validated.
    attester: accountAddress.optional(),
    // How a resolved dispute ended, and the reason code it was raised with
    // (#233). The reason is the contract's opaque u32.
    disputeOutcome: z.enum(DISPUTE_OUTCOMES).optional(),
    disputeReason: z.coerce.number().int().min(0).max(4_294_967_295).optional(),
    // Incremental sync (#234): only rows written at or after this instant.
    updatedSince: z.string().max(64).datetime({ offset: true }).optional(),
    sort: z.enum(VOUCHER_SORTS).default('createdAt'),
    // No default here: it depends on the sort, see `voucherOrder()`.
    order: z.enum(['asc', 'desc']).optional(),
    cursor: cursorParam,
    limit: limitParam,
    offset: z.coerce.number().int().min(0).default(0),
    fields: z.string().max(512).optional(),
    include: includeParam,
    count: countParam,
  })
  .refine(
    (q) => !q.createdFrom || !q.createdTo || Date.parse(q.createdFrom) <= Date.parse(q.createdTo),
    { message: 'must not be later than createdTo', path: ['createdFrom'] },
  )
  .refine((q) => !q.minAmount || !q.maxAmount || BigInt(q.minAmount) <= BigInt(q.maxAmount), {
    message: 'must not exceed maxAmount',
    path: ['minAmount'],
  });

/** The CSV export takes the filters but none of the paging or sort options. */
export const csvQuery = z.object({
  funder: accountAddress.optional(),
  provider: accountAddress.optional(),
  beneficiaryRef: z.string().max(64).refine(isValidRef, 'must be 64 hex characters').optional(),
  serviceCode: serviceCodeParam,
  status: statusList.optional(),
});

/**
 * `GET /vouchers/export` (#433): the same streamed CSV as `/vouchers.csv`,
 * reached by the path programme managers were promised, with every list
 * filter except paging/sorting/`fields`/`include`. `format` is explicit so
 * the route can grow a JSON export later without the path changing meaning;
 * only `csv` exists today and anything else is a 400 on this route rather
 * than a silently ignored parameter. Refined like `listQuery` so a reversed
 * range or amount band is refused instead of exporting an empty file that
 * looks like a programme with no vouchers.
 */
export const exportQuery = z
  .object({
    format: z.enum(['csv']).default('csv'),
    funder: accountAddress.optional(),
    provider: accountAddress.optional(),
    beneficiaryRef: z.string().max(64).refine(isValidRef, 'must be 64 hex characters').optional(),
    status: statusList.optional(),
    createdFrom: z.string().max(64).datetime({ offset: true }).optional(),
    createdTo: z.string().max(64).datetime({ offset: true }).optional(),
    minAmount: z
      .string()
      .max(64)
      .regex(BASE_UNITS, 'must be base units as an integer string')
      .optional(),
    maxAmount: z
      .string()
      .max(64)
      .regex(BASE_UNITS, 'must be base units as an integer string')
      .optional(),
  })
  .refine(
    (q) => !q.createdFrom || !q.createdTo || Date.parse(q.createdFrom) <= Date.parse(q.createdTo),
    { message: 'must not be later than createdTo', path: ['createdFrom'] },
  )
  .refine((q) => !q.minAmount || !q.maxAmount || BigInt(q.minAmount) <= BigInt(q.maxAmount), {
    message: 'must not exceed maxAmount',
    path: ['minAmount'],
  });

export const detailQuery = z.object({
  include: includeParam,
});

export const dueQuery = z.object({
  funder: accountAddress.optional(),
  provider: accountAddress.optional(),
  within: z
    .string()
    .max(16)
    .regex(/^\d+[hmd]$/, 'within must be like 72h, 30d, or 45m'),
});
