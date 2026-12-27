import { afterEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import {
  formatServicePrice,
  scheduledPriceOf,
  serviceKey,
  serviceLabels,
  topFundedServices,
} from '../lib/services.js';

afterEach(() => vi.restoreAllMocks());

describe('service price helpers', () => {
  it('builds the composite service key', () => {
    expect(serviceKey('GABC', 101)).toBe('GABC:101');
  });

  it('applies a schedule only once its effective time is reached', () => {
    const row = {
      price: '100',
      upcomingPrice: '200',
      upcomingFrom: new Date('2026-01-01T00:00:00Z'),
    };
    expect(scheduledPriceOf(row, new Date('2025-12-31T23:59:59Z'))).toBe(row);
    expect(scheduledPriceOf(row, new Date('2026-01-01T00:00:00Z'))).toEqual({
      price: '200',
      upcomingPrice: null,
      upcomingFrom: null,
    });
    expect(
      scheduledPriceOf({ price: '100', upcomingPrice: null, upcomingFrom: null }, new Date()),
    ).toEqual({
      price: '100',
      upcomingPrice: null,
      upcomingFrom: null,
    });
  });

  it('formats a service price with its display amount', () => {
    expect(
      formatServicePrice({ price: '2500000', upcomingPrice: null, upcomingFrom: null }),
    ).toEqual({
      price: '2500000',
      priceDisplay: '0.2500000',
      upcomingPrice: null,
      upcomingFrom: null,
    });
  });
});

describe('service aggregation helpers', () => {
  it('returns no labels and no funded services for empty input', async () => {
    const findMany = vi.spyOn(prisma.service, 'findMany');
    expect(await serviceLabels([])).toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
    expect(await topFundedServices([], 5)).toEqual([]);
  });

  it('totals vouchers by service, labels known rows and drops unknown ones', async () => {
    vi.spyOn(prisma.service, 'findMany').mockResolvedValue([
      { id: 'GONE:1', label: 'Antenatal visit' },
    ] as never);
    const result = await topFundedServices(
      [
        { providerAddress: 'GONE', serviceCode: 1, value: 10 },
        { providerAddress: 'GONE', serviceCode: 1, value: 5 },
        { providerAddress: 'GTWO', serviceCode: 2, value: 20 },
      ],
      10,
    );
    expect(result).toEqual([
      { id: 'GTWO:2', providerAddress: 'GTWO', serviceCode: 2, count: 1, value: 20, label: null },
      {
        id: 'GONE:1',
        providerAddress: 'GONE',
        serviceCode: 1,
        count: 2,
        value: 15,
        label: 'Antenatal visit',
      },
    ]);
    expect(await topFundedServices([], -1)).toEqual([]);
  });
});
