import { Address, Keypair, nativeToScVal } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { env } from '../env.js';
import { decodeEvent } from '../stellar/events.js';
import { Indexer } from '../stellar/indexer.js';

function fakeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger;
}

function registered(address: string, ledger: number) {
  return {
    id: `provider_registered-${ledger}`,
    contractId: env.REGISTRY_CONTRACT_ID,
    txHash: 'a'.repeat(64),
    ledger,
    ledgerClosedAt: '2026-12-01T00:00:00Z',
    topic: [
      nativeToScVal('provider_registered', { type: 'symbol' }),
      Address.fromString(address).toScVal(),
    ],
    value: nativeToScVal({
      name: 'Backfill Bulk Clinic',
      country: 'GH',
      registered_at: 1700000000,
    }),
  };
}

beforeEach(async () => {
  await prisma.contractEvent.deleteMany();
  await prisma.failedEvent.deleteMany();
  // Only this file's clinics: other files' providers have rows that
  // reference them, and deleting those would violate foreign keys.
  await prisma.provider.deleteMany({ where: { name: 'Backfill Bulk Clinic' } });
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('bulk backfill applyEvents (#412)', () => {
  it('loads a large page and stays idempotent when replayed', async () => {
    const items = Array.from({ length: 150 }, (_, i) => {
      const raw = registered(Keypair.random().publicKey(), 1000 + i);
      const decoded = decodeEvent(raw as never);
      if (!decoded) throw new Error('fixture did not decode');
      return { raw, decoded };
    });
    const indexer = new Indexer(fakeLog());

    expect(await indexer.applyEvents(items)).toBe(150);
    expect(await prisma.provider.count({ where: { name: 'Backfill Bulk Clinic' } })).toBe(150);
    expect(await prisma.contractEvent.count()).toBe(150);

    // Replaying the same page must not fail on duplicate primary keys.
    expect(await indexer.applyEvents(items)).toBe(150);
    expect(await prisma.provider.count({ where: { name: 'Backfill Bulk Clinic' } })).toBe(150);
    expect(await prisma.contractEvent.count()).toBe(150);

    const row = await prisma.contractEvent.findUniqueOrThrow({
      where: { id: 'provider_registered-1000' },
    });
    expect(row).toMatchObject({
      contract: 'registry',
      name: 'provider_registered',
      ledger: 1000,
      txHash: 'a'.repeat(64),
    });
    expect(JSON.parse(row.data)).toBeTruthy();
    // Two passes over 150 events; slower runners need more than the default.
  }, 30_000);
});
