import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../db.js';
import { reconcileRegistry, type RegistryReader } from '../stellar/reconcile-registry.js';

const ADDRESS = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';

const read: RegistryReader = {
  provider: async () => ({ name: 'Chain Clinic', country: 'NG', status: 1 }),
  services: async () => [
    {
      code: 7,
      label: 'Consultation',
      price: 20000000000000000000n,
      active: true,
      available: false,
    },
  ],
  service: async () => null,
};

beforeEach(async () => {
  await prisma.reconcileMismatch.deleteMany();
  await prisma.service.deleteMany();
  await prisma.voucher.deleteMany();
  await prisma.provider.deleteMany();
  await prisma.provider.create({
    data: {
      address: ADDRESS,
      name: 'Stale Clinic',
      country: 'KE',
      status: 'Pending',
      registeredAt: new Date(0),
      services: {
        create: {
          id: `${ADDRESS}:7`,
          code: 7,
          label: 'Consultation',
          price: '100',
          active: true,
          available: true,
        },
      },
    },
  });
});

afterAll(async () => {
  await prisma.reconcileMismatch.deleteMany();
  await prisma.service.deleteMany();
  await prisma.provider.deleteMany();
});

describe('registry reconciliation', () => {
  it('reports provider, price and availability drift without changing the read model', async () => {
    const result = await reconcileRegistry({ read });
    expect(result.mismatched).toBe(2);
    expect(result.fixed).toBe(0);
    const mismatches = await prisma.reconcileMismatch.findMany();
    expect(mismatches.map((row) => row.kind).sort()).toEqual(['provider', 'service']);
    expect(mismatches.find((row) => row.kind === 'service')?.fields).toContain('"field":"price"');
    expect((await prisma.service.findUniqueOrThrow({ where: { id: `${ADDRESS}:7` } })).price).toBe(
      '100',
    );
  });

  it('repairs from the registry and clears mismatch records', async () => {
    const result = await reconcileRegistry({ read, fix: true });
    expect(result.fixed).toBe(2);
    expect(await prisma.reconcileMismatch.count()).toBe(0);
    expect((await prisma.provider.findUniqueOrThrow({ where: { address: ADDRESS } })).name).toBe(
      'Chain Clinic',
    );
    const service = await prisma.service.findUniqueOrThrow({ where: { id: `${ADDRESS}:7` } });
    expect(service.price).toBe('20000000000000000000');
    expect(service.available).toBe(false);
  });

  it('does not mistake an unreadable registry for a missing provider', async () => {
    const result = await reconcileRegistry({
      read: {
        ...read,
        provider: async () => {
          throw new Error('RPC offline');
        },
      },
      fix: true,
    });
    expect(result.errors).toBe(1);
    expect(result.fixed).toBe(0);
    expect(await prisma.reconcileMismatch.count()).toBe(0);
  });

  it('counts an unreadable service list as an error and leaves the service alone', async () => {
    const result = await reconcileRegistry({
      read: {
        ...read,
        services: async () => {
          throw new Error('RPC offline');
        },
      },
      fix: true,
    });
    expect(result.errors).toBe(1);
    expect((await prisma.service.findUniqueOrThrow({ where: { id: `${ADDRESS}:7` } })).price).toBe(
      '100',
    );
  });

  it('reads inactive services individually because get_services excludes them', async () => {
    const result = await reconcileRegistry({
      read: {
        ...read,
        services: async () => [],
        service: async () => ({
          code: 7,
          label: 'Consultation',
          price: 500n,
          active: false,
          available: false,
        }),
      },
      fix: true,
    });
    expect(result.fixed).toBe(2);
    expect((await prisma.service.findUniqueOrThrow({ where: { id: `${ADDRESS}:7` } })).active).toBe(
      false,
    );
  });

  it('skips a provider that has no known services', async () => {
    await prisma.service.deleteMany();
    const result = await reconcileRegistry({ read, fix: true });
    expect(result).toMatchObject({ checked: 1, fixed: 1, errors: 0 });
  });

  it('records an error when a service code is no longer on the registry', async () => {
    const result = await reconcileRegistry({
      read: { ...read, services: async () => [], service: async () => null },
      fix: true,
    });
    expect(result).toMatchObject({ fixed: 1, errors: 1 });
    expect((await prisma.service.findUniqueOrThrow({ where: { id: `${ADDRESS}:7` } })).price).toBe(
      '100',
    );
  });

  it('reports a matching provider and service without mismatches', async () => {
    await prisma.provider.update({
      where: { address: ADDRESS },
      data: { name: 'Chain Clinic', country: 'NG', status: 'Active' },
    });
    await prisma.service.update({
      where: { id: `${ADDRESS}:7` },
      data: { price: '20000000000000000000', active: true, available: false },
    });
    const result = await reconcileRegistry({ read });
    expect(result).toEqual({ checked: 2, matched: 2, mismatched: 0, fixed: 0, errors: 0 });
    expect(await prisma.reconcileMismatch.count()).toBe(0);
  });
});
