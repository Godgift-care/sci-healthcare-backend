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

/** Whether the desk has ever seen this sponsor. */
export async function sponsorExists(address: string): Promise<boolean> {
  return (
    (await prisma.sponsor.findUnique({ where: { address }, select: { address: true } })) !== null
  );
}

/** Every match one sponsor made, oldest first, with what the impact summary needs. */
export function listSponsorMatches(sponsorAddress: string) {
  return prisma.sponsorMatch.findMany({
    where: { sponsorAddress },
    select: {
      matchedVoucherId: true,
      originalVoucherId: true,
      providerAddress: true,
      amount: true,
    },
    orderBy: [{ matchedAt: 'asc' }, { matchedVoucherId: 'asc' }],
  });
}

/** The clinic country for each provider address given. */
export async function listProviderCountries(
  addresses: readonly string[],
): Promise<{ address: string; country: string }[]> {
  if (addresses.length === 0) return [];
  return prisma.provider.findMany({
    where: { address: { in: [...addresses] } },
    select: { address: true, country: true },
  });
}

/** The opaque beneficiary reference on each voucher given. */
export async function listVoucherBeneficiaries(
  ids: readonly string[],
): Promise<{ id: string; beneficiaryRef: string }[]> {
  if (ids.length === 0) return [];
  return prisma.voucher.findMany({
    where: { id: { in: [...ids] } },
    select: { id: true, beneficiaryRef: true },
  });
}
