import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../db.js';
import {
  formatServicePrice,
  scheduledPriceOf,
  serviceKey,
  serviceLabels,
  topFundedServices,
} from '../lib/services.js';

const PROVIDER = 'GSERVICELIBPROVIDER22222222222222222222222222222222222';

async function cleanupProvider(): Promise<void> {
  await prisma.receipt.deleteMany({ where: { providerAddress: PROVIDER } });
  await prisma.voucher.deleteMany({ where: { providerAddress: PROVIDER } });
  await prisma.service.deleteMany({ where: { providerAddress: PROVIDER } });
  await prisma.provider.deleteMany({ where: { address: PROVIDER } });
}

beforeAll(cleanupProvider);

afterAll(async () => {
  await cleanupProvider();
  await prisma.$disconnect();
});

describe('services helpers', () => {
  it('resolves scheduled prices at the effective instant', () => {
    expect(serviceKey('GABC', 7)).toBe('GABC:7');
    const none = { price: '100', upcomingPrice: null, upcomingFrom: null };
    expect(scheduledPriceOf(none, new Date('2026-01-01'))).toEqual(none);
    const partial = { ...none, upcomingFrom: new Date('2026-01-01') };
    expect(scheduledPriceOf(partial, new Date())).toBe(partial);

    const future = {
      price: '100',
      upcomingPrice: '250',
      upcomingFrom: new Date('2026-12-31T00:00:00Z'),
    };
    const before = new Date('2026-12-22T00:00:00Z');
    expect(scheduledPriceOf(future, before)).toBe(future);

    const after = new Date('2027-01-01T00:00:00Z');
    expect(scheduledPriceOf(future, after)).toEqual({
      price: '250',
      upcomingPrice: null,
      upcomingFrom: null,
    });
  });

  it('formats the effective price and pending schedule', () => {
    const now = new Date('2027-01-01T00:00:00Z');
    expect(
      formatServicePrice(
        {
          price: '10000000',
          upcomingPrice: '20000000',
          upcomingFrom: new Date('2027-02-01T00:00:00Z'),
        },
        now,
      ),
    ).toEqual({
      price: '10000000',
      priceDisplay: '1.0000000',
      upcomingPrice: '20000000',
      upcomingFrom: new Date('2027-02-01T00:00:00Z'),
    });
  });

  it('ranks top funded services, resolves labels and caps the list', async () => {
    expect(await serviceLabels([])).toEqual(new Map());
    expect(await topFundedServices([], 5)).toEqual([]);

    await prisma.provider.create({
      data: {
        address: PROVIDER,
        name: 'Service Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(0),
      },
    });
    await prisma.service.createMany({
      data: [
        {
          id: `${PROVIDER}:7`,
          code: 7,
          label: 'Consultation',
          price: '100',
          active: true,
          providerAddress: PROVIDER,
        },
        {
          id: `${PROVIDER}:9`,
          code: 9,
          label: 'Unused',
          price: '100',
          active: true,
          providerAddress: PROVIDER,
        },
      ],
    });

    expect(await serviceLabels([{ providerAddress: PROVIDER, serviceCode: 7 }])).toEqual(
      new Map([[`${PROVIDER}:7`, 'Consultation']]),
    );

    const ranked = await topFundedServices(
      [
        { providerAddress: PROVIDER, serviceCode: 7, value: 10 },
        { providerAddress: PROVIDER, serviceCode: 9, value: 30 },
        { providerAddress: 'GUNKNOWN', serviceCode: 1, value: 20 },
        { providerAddress: 'GUNKNOWN', serviceCode: 1, value: 5 },
      ],
      2,
    );
    expect(ranked).toHaveLength(2);
    expect(ranked[0]).toMatchObject({
      id: `${PROVIDER}:9`,
      count: 1,
      value: 30,
      label: 'Unused',
    });
    expect(ranked[1]).toMatchObject({
      id: 'GUNKNOWN:1',
      count: 2,
      value: 25,
      label: null,
    });
    expect(
      await topFundedServices([{ providerAddress: PROVIDER, serviceCode: 7, value: 1 }], 0),
    ).toEqual([]);
  });
});
