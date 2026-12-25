import type { Prisma } from '@prisma/client';

import { prisma } from '../db.js';

/** The position of one sponsor in the directory order, for keyset paging. */
export type SponsorPosition = { firstSeenAt: Date; address: string };

/** Most recently seen first, with the address as the unique tie-break. */
const SPONSOR_ORDER = [
  { firstSeenAt: 'desc' },
  { address: 'desc' },
] satisfies Prisma.SponsorOrderByWithRelationInput[];

export function findSponsor(address: string) {
  return prisma.sponsor.findUnique({ where: { address } });
}

/** One keyset page: the rows strictly after `after`. */
export function listSponsorsAfter(after: SponsorPosition, take: number) {
  return prisma.sponsor.findMany({
    where: {
      OR: [
        { firstSeenAt: { lt: after.firstSeenAt } },
        { firstSeenAt: after.firstSeenAt, address: { lt: after.address } },
      ],
    },
    orderBy: SPONSOR_ORDER,
    take,
  });
}

/** One offset page, for clients that still page that way. */
export function listSponsors(page: { take: number; skip: number }) {
  return prisma.sponsor.findMany({ orderBy: SPONSOR_ORDER, ...page });
}

export function countSponsors(): Promise<number> {
  return prisma.sponsor.count();
}
