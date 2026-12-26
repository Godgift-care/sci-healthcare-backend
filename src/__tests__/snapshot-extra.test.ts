import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../db.js';
import {
  importSnapshot,
  SNAPSHOT_TABLES,
  SNAPSHOT_VERSION,
  type Snapshot,
} from '../lib/snapshot.js';

async function clearDatabase(): Promise<void> {
  await prisma.$transaction([
    prisma.webhookDelivery.deleteMany(),
    prisma.sponsorMatch.deleteMany(),
    prisma.sponsorBudgetEvent.deleteMany(),
    prisma.sponsor.deleteMany(),
    prisma.receipt.deleteMany(),
    prisma.voucher.deleteMany(),
    prisma.service.deleteMany(),
    prisma.providerStatusChange.deleteMany(),
    prisma.servicePriceChange.deleteMany(),
    prisma.governanceEvent.deleteMany(),
    prisma.contractEvent.deleteMany(),
    prisma.failedEvent.deleteMany(),
    prisma.faucetDrip.deleteMany(),
    prisma.reconcileMismatch.deleteMany(),
    prisma.attester.deleteMany(),
    prisma.provider.deleteMany(),
    prisma.deployment.deleteMany(),
    prisma.indexerState.deleteMany(),
    prisma.dailyStat.deleteMany(),
  ]);
}

function emptySnapshot(): Snapshot {
  const tables = Object.fromEntries(
    SNAPSHOT_TABLES.map((table) => [table, []]),
  ) as unknown as Snapshot['tables'];
  return {
    version: SNAPSHOT_VERSION,
    exportedAt: '2026-12-22T00:00:00.000Z',
    tables,
    cursor: null,
  };
}

beforeEach(clearDatabase);
afterAll(async () => {
  await clearDatabase();
  await prisma.$disconnect();
});

describe('snapshot validation', () => {
  it('rejects malformed, missing, mismatched and non-empty snapshots', async () => {
    await expect(importSnapshot(null as never)).rejects.toThrow('Snapshot must be a JSON object');
    await expect(importSnapshot({ ...emptySnapshot(), version: 2 })).rejects.toThrow(
      'Unsupported snapshot version: 2',
    );
    await expect(
      importSnapshot({ ...emptySnapshot(), tables: undefined } as never),
    ).rejects.toThrow('Snapshot is missing its tables');

    const missingTable = emptySnapshot();
    delete (missingTable.tables as Record<string, unknown>).provider;
    await expect(importSnapshot(missingTable)).rejects.toThrow(
      'Snapshot table is missing: provider',
    );

    const mismatchedCursor = emptySnapshot();
    mismatchedCursor.cursor = { id: 1 };
    await expect(importSnapshot(mismatchedCursor)).rejects.toThrow(
      'Snapshot cursor does not match its IndexerState table',
    );

    const badRow = emptySnapshot();
    (badRow.tables.provider as unknown[]).push(1);
    await expect(importSnapshot(badRow)).rejects.toThrow('Invalid row in snapshot table provider');

    await prisma.provider.create({
      data: {
        address: 'GSNAPSHOTPROVIDER22222222222222222222222222222222222',
        name: 'Existing',
        country: 'NG',
        status: 'Active',
        registeredAt: new Date(0),
      },
    });
    await expect(importSnapshot(emptySnapshot())).rejects.toThrow(
      'Snapshot import requires an empty database; provider is not empty',
    );
  });

  it('restores date strings and 64-bit voucher sequence values', async () => {
    await clearDatabase();
    const snapshot = emptySnapshot();
    snapshot.tables.provider.push({
      address: 'GSNAPSHOTPROVIDER22222222222222222222222222222222222',
      name: 'Restored',
      country: 'NG',
      status: 'Active',
      registeredAt: '2025-01-01T00:00:00.000Z',
      updatedAt: '2025-01-02T00:00:00.000Z',
    });
    snapshot.tables.voucher.push({
      id: 'snap-voucher',
      funder: 'GSNAPSHOTFUNDER22222222222222222222222222222222222222',
      beneficiaryRef: 'a'.repeat(64),
      providerAddress: 'GSNAPSHOTPROVIDER22222222222222222222222222222222222',
      serviceCode: 101,
      amount: '100',
      status: 'Funded',
      seq: '9007199254740993',
      createdAt: '2025-01-01T00:00:00.000Z',
      expiresAt: '2026-01-01T00:00:00.000Z',
    });
    const state = { id: 1, lastLedger: 99, updatedAt: '2025-01-01T00:00:00.000Z' };
    snapshot.tables.indexerState.push(state);
    snapshot.cursor = state;

    await importSnapshot(snapshot);
    const voucher = await prisma.voucher.findUniqueOrThrow({ where: { id: 'snap-voucher' } });
    expect(voucher.seq).toBe(9007199254740993n);
    expect(voucher.createdAt).toBeInstanceOf(Date);
    expect(
      (
        await prisma.provider.findUniqueOrThrow({
          where: { address: 'GSNAPSHOTPROVIDER22222222222222222222222222222222222' },
        })
      ).registeredAt,
    ).toBeInstanceOf(Date);
  });
});
