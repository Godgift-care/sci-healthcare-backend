import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../db.js';
import { serviceLabels, topFundedServices } from '../lib/services.js';

const PROVIDER_A = `G${'S'.repeat(55)}`;
const PROVIDER_B = `G${'T'.repeat(55)}`;

async function reset(): Promise<void> {
  await prisma.service.deleteMany({ where: { providerAddress: { in: [PROVIDER_A, PROVIDER_B] } } });
  await prisma.provider.deleteMany({ where: { address: { in: [PROVIDER_A, PROVIDER_B] } } });
}

beforeEach(reset);
afterAll(async () => {
  await reset();
  await prisma.$disconnect();
});

describe('service ranking helpers', () => {
  it('returns nothing for an empty list and an empty label lookup', async () => {
    expect(await topFundedServices([], 5)).toEqual([]);
    expect(await serviceLabels([])).toEqual(new Map());
  });

  it('groups by provider and code, resolves known labels and caps at the limit', async () => {
    await prisma.provider.create({
      data: {
        address: PROVIDER_A,
        name: 'Service Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(0),
        services: {
          create: {
            id: `${PROVIDER_A}:101`,
            code: 101,
            label: 'Consultation',
            price: '100',
          },
        },
      },
    });
    const rows = await topFundedServices(
      [
        { providerAddress: PROVIDER_A, serviceCode: 101, value: 10 },
        { providerAddress: PROVIDER_A, serviceCode: 101, value: 15 },
        { providerAddress: PROVIDER_B, serviceCode: 202, value: 7 },
      ],
      2,
    );
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      id: `${PROVIDER_A}:101`,
      count: 2,
      value: 25,
      label: 'Consultation',
    });
    expect(rows[1]).toMatchObject({
      id: `${PROVIDER_B}:202`,
      count: 1,
      value: 7,
      label: null,
    });
  });
});
