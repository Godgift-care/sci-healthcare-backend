import { StrKey } from '@stellar/stellar-sdk';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import * as contractEventRepository from '../repositories/contract-events.js';
import * as receiptRepository from '../repositories/receipts.js';
import * as voucherRepository from '../repositories/vouchers.js';
import { decimalString, fromBaseUnits } from '../lib/amounts.js';
import { isValidRef } from '../lib/beneficiary.js';
import {
  countParam,
  cursorParam,
  decodeSortCursor,
  encodeSortCursor,
  limitParam,
  nextPageLink,
} from '../lib/cursor.js';
import { ApiError } from '../lib/errors.js';
import {
  lifecycleEventForStatus,
  statusForLifecycleToken,
  VOUCHER_EVENT_STATUS,
} from '../lib/event-bus.js';
import { LIST_ROUTE_RATE_LIMIT } from '../lib/rate-limits.js';
import { serviceLabels } from '../lib/services.js';

/**
 * One beneficiary's whole voucher activity, oldest first (#435):
 * `GET /beneficiaries/{address}/history`.
 *
 * The path segment is called `address` because that is the shape the
 * request arrived in; this protocol identifies a beneficiary by the
 * 32-byte HMAC reference (`beneficiaryRef`), not by a Stellar account, so
 * the segment accepts both spellings and says which it took:
 *
 * - a 64-hex beneficiary reference → every voucher carrying that reference
 *   (the patient view: what was funded for this person, claimed, attested,
 *   settled or disputed, and when);
 * - a Stellar account address → every voucher that address funded. There is
 *   no beneficiary wallet on chain to read, and pretending the funder *is*
 *   the beneficiary would mislabel the feed, so the response carries
 *   `kind: 'stellarAddress'` alongside the rows.
 *
 * Anything else is a 400 `invalid_query`: a typo must not answer as an
 * empty history, which is indistinguishable from a person with no care.
 * A well-formed identifier with no activity answers 200 with an empty
 * history — a reference is not a registry row, so there is no canonical
 * "unknown beneficiary" to 404 on, and a new patient legitimately has
 * none yet.
 *
 * Entries are the contract events for the in-scope vouchers, in ledger
 * order — the same trail `GET /vouchers/{id}/events` serves, gathered
 * across every voucher the identifier touches. A voucher with no indexed
 * events (a row written before event retention, or a fixture) still
 * contributes one entry per lifecycle timestamp it carries, synthesised
 * with a null ledger/txHash rather than dropped: the care happened even
 * where the event log cannot prove it, and the entry says so by having no
 * hash. A settled voucher with a receipt but no settled event likewise
 * contributes its settlement from the receipt row.
 *
 * `order=asc` (the default) walks oldest first — chronological, like the
 * provider history — and `order=desc` newest first. `limit`/`offset` and
 * the sort cursor page the merged feed exactly as the other list routes
 * page theirs; `?status=` keeps only entries that left a voucher in (or
 * are named for) one lifecycle state, accepting `settled` and
 * `voucher_settled` alike.
 */

const historyQuery = z.object({
  order: z.enum(['asc', 'desc']).default('asc'),
  status: z.string().max(64).optional(),
  cursor: cursorParam,
  limit: limitParam,
  offset: z.coerce.number().int().min(0).default(0),
  count: countParam,
});

type HistoryEntry = {
  /** On-chain event id, or a synthesised `<voucherId>:<status>` key. */
  id: string;
  voucherId: string;
  /** Contract event name (`voucher_settled`), or one synthesised likewise. */
  type: string;
  /** The lifecycle word (`settled`). */
  event: string;
  status: string;
  providerAddress: string;
  providerName: string | null;
  serviceCode: number;
  serviceLabel: string | null;
  amount: string;
  amountDisplay: string;
  ledger: number | null;
  txHash: string | null;
  /** When the transition happened (ledger close, or the voucher timestamp). */
  at: Date;
  /** `event` for contract events, `voucher`/`receipt` for synthesised rows. */
  kind: 'event' | 'voucher' | 'receipt';
};

type VoucherRow = {
  id: string;
  funder: string;
  beneficiaryRef: string;
  providerAddress: string;
  serviceCode: number;
  amount: string;
  status: string;
  createdAt: Date;
  claimedAt: Date | null;
  attestedAt: Date | null;
  disputeResolvedAt: Date | null;
  refundedAt: Date | null;
  settledNet: string | null;
  settledFee: string | null;
  provider: { name: string } | null;
};

function baseEntry(
  voucher: VoucherRow,
  labels: Map<string, string>,
  status: string,
): Omit<HistoryEntry, 'id' | 'type' | 'ledger' | 'txHash' | 'at' | 'kind'> {
  return {
    voucherId: voucher.id,
    event: lifecycleEventForStatus(status),
    status,
    providerAddress: voucher.providerAddress,
    providerName: voucher.provider?.name ?? null,
    serviceCode: voucher.serviceCode,
    serviceLabel: labels.get(`${voucher.providerAddress}:${voucher.serviceCode}`) ?? null,
    amount: voucher.amount,
    amountDisplay: fromBaseUnits(voucher.amount),
  };
}

/** One synthesised entry for a lifecycle timestamp a voucher carries. */
function synthesised(
  voucher: VoucherRow,
  labels: Map<string, string>,
  status: string,
  at: Date,
  kind: 'voucher' | 'receipt' = 'voucher',
): HistoryEntry {
  return {
    ...baseEntry(voucher, labels, status),
    id: `${voucher.id}:${lifecycleEventForStatus(status)}`,
    type: `voucher_${lifecycleEventForStatus(status)}`,
    ledger: null,
    txHash: null,
    at,
    kind,
  };
}

export function beneficiaryRoutes(app: FastifyInstance): void {
  app.get(
    '/beneficiaries/:address/history',
    {
      config: { rateLimit: LIST_ROUTE_RATE_LIMIT },
      schema: {
        tags: ['beneficiaries'],
        summary: "One beneficiary's chronological voucher activity",
        description:
          'Every voucher lifecycle transition for one beneficiary, oldest first by ' +
          'default (?order=desc for newest first). {address} is a 64-hex beneficiary ' +
          'reference, or a Stellar account address whose funded vouchers are returned ' +
          'with kind:"stellarAddress". Entries carry the contract event id, voucher, ' +
          'lifecycle status, clinic, service, amount, ledger and tx hash; a voucher ' +
          'with no indexed event contributes synthesised entries with null ledger/' +
          'txHash. limit/offset/cursor page the feed; ?status=settled keeps one ' +
          'lifecycle state. An identifier with no activity answers an empty history.',
      },
    },
    async (req, reply) => {
      const { address } = req.params as { address: string };
      const byRef = isValidRef(address);
      const byAddress = !byRef && address.length === 56 && StrKey.isValidEd25519PublicKey(address);
      if (!byRef && !byAddress) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', [
          {
            code: 'custom',
            path: ['address'],
            message: 'must be a 64-hex beneficiary reference or a Stellar account address',
          },
        ]);
      }

      const parsed = historyQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }
      const { order, status, cursor, limit, offset, count } = parsed.data;

      let statusFilter: string | null = null;
      if (status !== undefined) {
        statusFilter = statusForLifecycleToken(status);
        if (!statusFilter) {
          throw new ApiError(400, 'invalid_query', 'Invalid query parameters', [
            {
              code: 'custom',
              path: ['status'],
              message: 'must be a lifecycle state such as settled, claimed or voucher_settled',
            },
          ]);
        }
      }

      // `amount` is a Decimal on PostgreSQL and a string on SQLite.
      const vouchers: VoucherRow[] = (
        await voucherRepository.listVouchersForBeneficiary(address, byRef)
      ).map((v) => ({
        ...v,
        amount: decimalString(v.amount),
        settledNet: v.settledNet === null ? null : decimalString(v.settledNet),
        settledFee: v.settledFee === null ? null : decimalString(v.settledFee),
      }));
      const voucherIds = vouchers.map((v) => v.id);
      const byVoucherId = new Map(vouchers.map((v) => [v.id, v]));

      const [events, receipts, labels] = await Promise.all([
        voucherIds.length === 0
          ? Promise.resolve([] as Awaited<ReturnType<typeof eventsFor>>)
          : eventsFor(voucherIds),
        receiptRepository.listReceiptsForBeneficiary(address, byRef, voucherIds),
        serviceLabels(vouchers),
      ]);

      const entries: HistoryEntry[] = [];
      const settledEventVouchers = new Set<string>();
      for (const row of events) {
        if (!row.voucherId) continue;
        const voucher = byVoucherId.get(row.voucherId);
        if (!voucher) continue;
        const status = VOUCHER_EVENT_STATUS[row.name];
        if (row.name === 'voucher_settled') settledEventVouchers.add(row.voucherId);
        entries.push({
          ...baseEntry(voucher, labels, status ?? voucher.status),
          id: row.id,
          type: row.name,
          ledger: row.ledger,
          txHash: row.txHash,
          at: row.closedAt,
          kind: 'event',
        });
      }

      // Vouchers the event log cannot speak for (see the header): one entry
      // per lifecycle timestamp they carry, plus the receipt settlement
      // where no settled event proved it first.
      const eventVouchers = new Set(events.flatMap((e) => (e.voucherId ? [e.voucherId] : [])));
      for (const voucher of vouchers) {
        if (!eventVouchers.has(voucher.id)) {
          entries.push(synthesised(voucher, labels, 'Funded', voucher.createdAt));
          if (voucher.claimedAt)
            entries.push(synthesised(voucher, labels, 'Claimed', voucher.claimedAt));
          if (voucher.attestedAt)
            entries.push(synthesised(voucher, labels, 'Attested', voucher.attestedAt));
          // No disputed-at timestamp exists on the voucher row (only the
          // deadline and the resolution), so a dispute with no event cannot
          // be placed in time honestly and is left to the event log.
          if (voucher.refundedAt)
            entries.push(synthesised(voucher, labels, 'Refunded', voucher.refundedAt));
        }
        if (!settledEventVouchers.has(voucher.id) && voucher.status === 'Settled') {
          const receipt = receipts.find((r) => r.voucherId === voucher.id);
          if (receipt)
            entries.push(synthesised(voucher, labels, 'Settled', receipt.settledAt, 'receipt'));
        }
      }

      const filtered = statusFilter ? entries.filter((e) => e.status === statusFilter) : entries;
      const direction = order === 'asc' ? 1 : -1;
      filtered.sort((a, b) => {
        const byTime = a.at.getTime() - b.at.getTime();
        if (byTime !== 0) return byTime * direction;
        return (a.id < b.id ? -1 : a.id > b.id ? 1 : 0) * direction;
      });

      let afterCursor = filtered;
      if (cursor) {
        const decoded = decodeSortCursor(cursor);
        if (!decoded || decoded.sort !== 'at' || decoded.order !== order) {
          throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
        }
        const cursorAt = Date.parse(decoded.value);
        if (Number.isNaN(cursorAt)) throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
        afterCursor = filtered.filter((entry) => {
          const time = entry.at.getTime();
          if (time !== cursorAt) return order === 'asc' ? time > cursorAt : time < cursorAt;
          return order === 'asc' ? entry.id > decoded.id : entry.id < decoded.id;
        });
      }

      const page = afterCursor.slice(offset, offset + limit + 1);
      const hasNext = page.length > limit;
      const rows = hasNext ? page.slice(0, limit) : page;
      const last = rows[rows.length - 1];
      const nextCursor = hasNext && last ? encodeSortCursor(last.at, last.id, 'at', order) : null;
      const link = nextPageLink(req.url, nextCursor);
      if (link) reply.header('link', link);

      const totalSpend = receipts
        .reduce((acc, r) => acc + BigInt(decimalString(r.amount)), 0n)
        .toString();

      return {
        address,
        beneficiaryRef: byRef ? address : null,
        kind: byRef ? 'beneficiaryRef' : 'stellarAddress',
        ...(count ? { total: filtered.length } : {}),
        limit,
        offset,
        nextCursor,
        order,
        voucherCount: vouchers.length,
        settledCount: receipts.length,
        totalSpend,
        totalSpendDisplay: fromBaseUnits(totalSpend),
        history: rows.map((entry) => ({ ...entry, at: entry.at.toISOString() })),
      };
    },
  );
}

async function eventsFor(voucherIds: readonly string[]) {
  return contractEventRepository.listEventsByVouchers(voucherIds);
}
