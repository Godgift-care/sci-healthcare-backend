import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../db.js';
import { countMatches, searchAll } from '../repositories/search.js';

const PROVIDER = 'GSEARCHREPOPROVIDER2222222222222222222222222222222222222';
const VOUCHER_IDS = ['970000000001', '970000000002', '970000000003'];

async function cleanup(): Promise<void> {
  await prisma.voucher.deleteMany({ where: { id: { in: VOUCHER_IDS } } });
  await prisma.service.deleteMany({ where: { providerAddress: PROVIDER } });
  await prisma.provider.deleteMany({ where: { address: PROVIDER } });
}

beforeAll(async () => {
  await cleanup();
  const now = new Date('2026-12-01T00:00:00Z');
  await prisma.provider.create({
    data: {
      address: PROVIDER,
      name: 'Zebrawood Maternity Clinic',
      country: 'NG',
      status: 'Active',
      registeredAt: now,
    },
  });
  await prisma.service.create({
    data: {
      id: `${PROVIDER}:1`,
      providerAddress: PROVIDER,
      code: 1,
      label: 'Antenatal visit',
      description: 'Zebrawood antenatal checkup and scan',
      price: '100',
    },
  });
  for (const [i, id] of VOUCHER_IDS.entries()) {
    await prisma.voucher.create({
      data: {
        id,
        funder: 'GFUNDER',
        beneficiaryRef: 'a'.repeat(64),
        providerAddress: PROVIDER,
        serviceCode: 1,
        amount: '100',
        status: 'Funded',
        createdAt: now,
        expiresAt: now,
        // Words, not digits: Postgres full-text search would match the `1` in
        // the injection probe below against a memo ending in `1`.
        memo: i < 2 ? `zebrawood visit ${['first', 'second'][i]}` : 'unrelated memo',
      },
    });
  }
});

afterAll(async () => {
  await cleanup();
  await prisma.$disconnect();
});

describe('search repository', () => {
  it('finds matches in every table and honours the limit', async () => {
    const hits = await searchAll('zebrawood', 10);
    expect(hits.vouchers.map((v) => v.id)).toEqual(VOUCHER_IDS.slice(0, 2));
    expect(hits.providers.map((p) => p.address)).toEqual([PROVIDER]);
    expect(hits.services.map((s) => s.id)).toEqual([`${PROVIDER}:1`]);

    expect((await searchAll('zebrawood', 1)).vouchers).toHaveLength(1);
  });

  it('counts matches per table', async () => {
    expect(await countMatches('zebrawood')).toEqual({ vouchers: 2, providers: 1, services: 1 });
    expect(await countMatches('no-such-term-anywhere')).toEqual({
      vouchers: 0,
      providers: 0,
      services: 0,
    });
  });

  it('treats the search term as data, not SQL', async () => {
    const hits = await searchAll(`' OR 1=1 --`, 10);
    expect(hits.vouchers).toEqual([]);
    expect(hits.providers).toEqual([]);
  });
});
