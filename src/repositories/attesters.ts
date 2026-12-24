import type { Prisma } from '@prisma/client';

import { prisma } from '../db.js';

/** The position of one attester in the roster order, for keyset paging (#482). */
export type AttesterPosition = { active: boolean; addedAt: Date; address: string };

export type AttesterFilter = { activeOnly: boolean };

/** Active first, then newest first, with the address as the unique tie-break. */
const ATTESTER_ORDER = [
  { active: 'desc' },
  { addedAt: 'desc' },
  { address: 'desc' },
] satisfies Prisma.AttesterOrderByWithRelationInput[];

function attesterWhere(filter: AttesterFilter): Prisma.AttesterWhereInput {
  return filter.activeOnly ? { active: true } : {};
}

/**
 * The rows strictly after `position` in `ATTESTER_ORDER`. `active` sorts
 * descending, so every removed attester comes after any active position.
 */
function afterAttester({ active, addedAt, address }: AttesterPosition): Prisma.AttesterWhereInput {
  return {
    OR: [
      ...(active ? [{ active: false }] : []),
      { active, addedAt: { lt: addedAt } },
      { active, addedAt, address: { lt: address } },
    ],
  };
}

export function findAttester(address: string) {
  return prisma.attester.findUnique({ where: { address } });
}

/** One keyset page: the rows strictly after `after`. */
export function listAttestersAfter(filter: AttesterFilter, after: AttesterPosition, take: number) {
  return prisma.attester.findMany({
    where: { AND: [attesterWhere(filter), afterAttester(after)] },
    orderBy: ATTESTER_ORDER,
    take,
  });
}

/** One offset page, for clients that still page that way. */
export function listAttesters(filter: AttesterFilter, page: { take: number; skip: number }) {
  return prisma.attester.findMany({
    where: attesterWhere(filter),
    orderBy: ATTESTER_ORDER,
    ...page,
  });
}

export function countAttesters(filter: AttesterFilter): Promise<number> {
  return prisma.attester.count({ where: attesterWhere(filter) });
}
