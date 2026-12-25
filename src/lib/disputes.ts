/**
 * The lifecycle of one dispute (#455).
 *
 * The contract has no dispute object of its own: a dispute is a state a
 * voucher goes through, at most once, so a dispute is identified by the id of
 * its voucher. What happened is read from the append-only event log. How it
 * stands is read from the voucher row, because the log can be shorter than the
 * dispute: `EVENT_RETENTION_DAYS` prunes the events of finished vouchers, and
 * a voucher repaired from chain state never had them.
 */

import type { ContractEvent } from '@prisma/client';

import { prisma } from '../db.js';

/**
 * The events that make up a dispute, from the attestation that opens the
 * window to the payout that follows the ruling. Funding, claiming and the care
 * receipt belong to the voucher, and `GET /vouchers/:id/events` has them.
 */
export const DISPUTE_EVENTS = [
  'voucher_attested',
  'voucher_disputed',
  'dispute_resolved',
  'voucher_settled',
  'voucher_refunded',
] as const;

export const DISPUTE_STATUSES = ['Open', 'Resolved'] as const;
export type DisputeStatus = (typeof DISPUTE_STATUSES)[number];

type DisputeColumns = {
  status: string;
  disputeReason: number | null;
  disputeOutcome: string | null;
};

/**
 * Where a voucher's dispute stands, or `null` if it was never disputed.
 *
 * `disputeReason` outlives the `Disputed` status, so a resolved dispute is
 * still found. A voucher that has moved on without a recorded outcome is
 * resolved too: only a ruling takes a voucher out of `Disputed`.
 */
export function disputeStatusOf(voucher: DisputeColumns): DisputeStatus | null {
  const { status, disputeReason, disputeOutcome } = voucher;
  if (disputeOutcome !== null) return 'Resolved';
  if (status === 'Disputed') return 'Open';
  return disputeReason === null ? null : 'Resolved';
}

export type Dispute = {
  id: string;
  status: DisputeStatus;
  reason: number | null;
  outcome: string | null;
  resolvedAt: Date | null;
  resolvedBy: string | null;
  /** Oldest first; the event id breaks ties within a ledger. */
  events: ContractEvent[];
};

/** One dispute with its events, or `null` if that voucher was never disputed. */
export async function findDispute(id: string): Promise<Dispute | null> {
  const voucher = await prisma.voucher.findUnique({
    where: { id },
    select: {
      status: true,
      disputeReason: true,
      disputeOutcome: true,
      disputeResolvedAt: true,
      disputeResolvedBy: true,
    },
  });
  const status = voucher && disputeStatusOf(voucher);
  if (!status) return null;

  const events = await prisma.contractEvent.findMany({
    where: { voucherId: id, name: { in: [...DISPUTE_EVENTS] } },
    orderBy: [{ ledger: 'asc' }, { id: 'asc' }],
  });

  return {
    id,
    status,
    reason: voucher.disputeReason,
    outcome: voucher.disputeOutcome,
    resolvedAt: voucher.disputeResolvedAt,
    resolvedBy: voucher.disputeResolvedBy,
    events,
  };
}
