import { describe, expect, it } from 'vitest';

import { serviceKey, serviceLabels, topFundedServices } from '../lib/services.js';

describe('service aggregation helpers', () => {
  it('groups top funded services, resolves missing labels and applies the cap', async () => {
    const rows = [
      { providerAddress: 'GPROVIDERONE', serviceCode: 101, value: 10 },
      { providerAddress: 'GPROVIDERONE', serviceCode: 101, value: 5 },
      { providerAddress: 'GPROVIDERTWO', serviceCode: 202, value: 20 },
    ];
    const ranked = await topFundedServices(rows, 10);
    expect(ranked).toEqual([
      {
        id: serviceKey('GPROVIDERTWO', 202),
        providerAddress: 'GPROVIDERTWO',
        serviceCode: 202,
        label: null,
        count: 1,
        value: 20,
      },
      {
        id: serviceKey('GPROVIDERONE', 101),
        providerAddress: 'GPROVIDERONE',
        serviceCode: 101,
        label: null,
        count: 2,
        value: 15,
      },
    ]);
    expect(await topFundedServices(rows, 0)).toEqual([]);
    expect(await topFundedServices([], 5)).toEqual([]);
  });

  it('returns an empty label map when there are no rows', async () => {
    expect(await serviceLabels([])).toEqual(new Map());
  });
});
