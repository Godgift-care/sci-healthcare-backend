import { prisma } from '../db.js';

/** Every service an active clinic currently offers, for the merged catalogue. */
export function listOfferedServices() {
  return prisma.service.findMany({
    where: { active: true, provider: { status: 'Active' } },
    select: {
      code: true,
      label: true,
      price: true,
      upcomingPrice: true,
      upcomingFrom: true,
      providerAddress: true,
    },
  });
}

/** The active clinics offering one service, each with its price row. */
export function listServiceOffers(code: number) {
  return prisma.service.findMany({
    where: { code, active: true, provider: { status: 'Active' } },
    include: { provider: { select: { address: true, name: true, country: true } } },
  });
}

/** One clinic's price list; `active` narrows it to listed or delisted entries. */
export function listProviderServices(providerAddress: string, active?: boolean) {
  return prisma.service.findMany({
    where: { providerAddress, ...(active === undefined ? {} : { active }) },
    select: {
      code: true,
      label: true,
      price: true,
      active: true,
      upcomingPrice: true,
      upcomingFrom: true,
    },
  });
}

/** Every observed price of one clinic's service, oldest first. */
export function listPriceChanges(providerAddress: string, code: number) {
  return prisma.servicePriceChange.findMany({
    where: { providerAddress, code },
    orderBy: [{ ledger: 'asc' }, { id: 'asc' }],
  });
}
