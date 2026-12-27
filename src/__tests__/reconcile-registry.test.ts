import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { nativeToScVal } from '@stellar/stellar-sdk';

import { prisma } from '../db.js';
import { server } from '../stellar/client.js';
import {
  reconcileRegistry,
  registryReader,
  type RegistryReader,
} from '../stellar/reconcile-registry.js';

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

  it('counts a failed service read and an unknown inactive service as errors', async () => {
    const readFailed = await reconcileRegistry({
      read: {
        ...read,
        services: async () => {
          throw new Error('RPC offline');
        },
      },
    });
    expect(readFailed.errors).toBe(1);

    const missing = await reconcileRegistry({
      read: {
        ...read,
        services: async () => [],
        service: async () => null,
      },
    });
    expect(missing.errors).toBe(1);

    const throwing = await reconcileRegistry({
      read: {
        ...read,
        services: async () => [],
        service: async () => {
          throw new Error('service read failed');
        },
      },
    });
    expect(throwing.errors).toBe(1);
  });

  it('marks a matching provider and service as matched', async () => {
    await prisma.provider.update({
      where: { address: ADDRESS },
      data: { name: 'Chain Clinic', country: 'NG', status: 'Active' },
    });
    await prisma.service.update({
      where: { id: `${ADDRESS}:7` },
      data: {
        label: 'Consultation',
        price: '20000000000000000000',
        active: true,
        available: false,
      },
    });
    const result = await reconcileRegistry({ read });
    expect(result).toEqual({ checked: 2, matched: 2, mismatched: 0, fixed: 0, errors: 0 });
    expect(await prisma.reconcileMismatch.count()).toBe(0);
  });

  it('skips a provider that has no service rows', async () => {
    await prisma.service.deleteMany();
    const result = await reconcileRegistry({
      read: {
        ...read,
        provider: async () => ({ name: 'Stale Clinic', country: 'KE', status: 0 }),
      },
    });
    expect(result).toMatchObject({ checked: 1, matched: 1, errors: 0 });
  });

  it('skips providers without services and counts read errors without fixing', async () => {
    const noServices = 'GNOOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';
    await prisma.provider.create({
      data: {
        address: noServices,
        name: 'Chain Clinic',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(0),
      },
    });
    const result = await reconcileRegistry({
      read: {
        ...read,
        provider: async () => ({ name: 'Chain Clinic', country: 'NG', status: 1 }),
      },
    });
    expect(result.matched).toBeGreaterThanOrEqual(1);

    const servicesFail = await reconcileRegistry({
      read: {
        ...read,
        services: async () => {
          throw new Error('services unavailable');
        },
      },
    });
    expect(servicesFail.errors).toBeGreaterThanOrEqual(1);

    const missingService = await reconcileRegistry({
      read: {
        ...read,
        services: async () => [],
        service: async () => null,
      },
    });
    expect(missingService.errors).toBeGreaterThanOrEqual(1);

    const serviceThrows = await reconcileRegistry({
      read: {
        ...read,
        services: async () => [],
        service: async () => {
          throw new Error('service unavailable');
        },
      },
    });
    expect(serviceThrows.errors).toBeGreaterThanOrEqual(1);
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
});
