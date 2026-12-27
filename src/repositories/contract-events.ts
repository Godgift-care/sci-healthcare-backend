import type { Prisma } from '@prisma/client';

import { prisma } from '../db.js';

/** Where one event sits in the log: ledger, then the RPC's event id. */
export type EventPosition = { ledger: number; id: string };

/** Chain order, with the event id as the unique tie-break. */
const CHAIN_ORDER = [
  { ledger: 'asc' },
  { id: 'asc' },
] satisfies Prisma.ContractEventOrderByWithRelationInput[];

/** Every event one transaction emitted. Hashes are stored in lower case. */
export function listEventsByTransaction(txHash: string) {
  return prisma.contractEvent.findMany({ where: { txHash }, orderBy: CHAIN_ORDER });
}

/** One voucher's whole contract trail, oldest first. */
export function listEventsByVoucher(voucherId: string) {
  return prisma.contractEvent.findMany({ where: { voucherId }, orderBy: CHAIN_ORDER });
}

/** The whole contract trail of a set of vouchers, oldest first (#431). */
export function listEventsByVouchers(voucherIds: readonly string[]) {
  return prisma.contractEvent.findMany({
    where: { voucherId: { in: [...voucherIds] } },
    orderBy: CHAIN_ORDER,
  });
}

/** The event a resuming stream last saw, or null once it is no longer retained. */
export function findEventPosition(id: string) {
  return prisma.contractEvent.findUnique({
    where: { id },
    select: { id: true, ledger: true, voucherId: true },
  });
}

/** The named events of a set of vouchers strictly after `after`, oldest first. */
export function listVoucherEventsAfter(query: {
  voucherIds: string[];
  names: string[];
  after: EventPosition;
  take: number;
}) {
  const { voucherIds, names, after, take } = query;
  return prisma.contractEvent.findMany({
    where: {
      voucherId: { in: voucherIds },
      name: { in: names },
      OR: [{ ledger: { gt: after.ledger } }, { ledger: after.ledger, id: { gt: after.id } }],
    },
    orderBy: CHAIN_ORDER,
    take,
  });
}
