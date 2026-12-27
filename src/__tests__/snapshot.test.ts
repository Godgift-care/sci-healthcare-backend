import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { gzipSync } from 'node:zlib';

import type { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  SNAPSHOT_TABLES,
  SNAPSHOT_VERSION,
  exportSnapshot,
  importSnapshot,
  readSnapshot,
  type Snapshot,
} from '../lib/snapshot.js';

const tempDir = mkdtempSync(path.join(tmpdir(), 'snapshot-test-'));
afterAll(() => rmSync(tempDir, { recursive: true, force: true }));

function writeSnapshotFile(name: string, value: unknown): string {
  const file = path.join(tempDir, name);
  writeFileSync(file, gzipSync(Buffer.from(JSON.stringify(value))));
  return file;
}

function fakeClient(
  options: { counts?: Record<string, number>; tables?: Record<string, unknown[]> } = {},
) {
  const createMany = vi.fn(async (_args: { data: Record<string, unknown>[] }) => ({}));
  const tables = options.tables ?? {};
  const client = {
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<void>) => fn(client)),
    createMany,
  } as unknown as Record<string, unknown> & { $transaction: unknown; createMany: unknown };
  for (const table of SNAPSHOT_TABLES) {
    client[table] = {
      findMany: vi.fn(async () => tables[table] ?? []),
      count: vi.fn(async () => options.counts?.[table] ?? 0),
      createMany,
    };
  }
  return { client: client as unknown as PrismaClient, createMany };
}

function emptyTables(): Record<string, unknown[]> {
  return Object.fromEntries(SNAPSHOT_TABLES.map((table) => [table, []]));
}

function snapshotOf(overrides: Partial<Snapshot> = {}): Snapshot {
  return {
    version: SNAPSHOT_VERSION,
    exportedAt: '2026-01-01T00:00:00.000Z',
    tables: emptyTables() as Snapshot['tables'],
    cursor: null,
    ...overrides,
  };
}

describe('snapshot export and read', () => {
  it('returns a null cursor when no indexer state row exists', async () => {
    const { client } = fakeClient();
    const snapshot = await exportSnapshot(client);
    expect(snapshot.cursor).toBeNull();
  });

  it('serialises bigint values and reads the indexer cursor', async () => {
    const { client } = fakeClient({
      tables: { indexerState: [{ id: 1, lastLedger: 42, leaseExpiresAt: null, extra: 9n }] },
    });
    const snapshot = await exportSnapshot(client);
    expect(snapshot.cursor).toEqual({ id: 1, lastLedger: 42, leaseExpiresAt: null, extra: '9' });
  });

  it('rejects invalid snapshot envelopes', async () => {
    await expect(readSnapshot(writeSnapshotFile('null.json.gz', null))).rejects.toThrow(
      'Snapshot must be a JSON object',
    );
    await expect(
      readSnapshot(writeSnapshotFile('version.json.gz', snapshotOf({ version: 99 }))),
    ).rejects.toThrow('Unsupported snapshot version: 99');
    await expect(
      readSnapshot(
        writeSnapshotFile('no-tables.json.gz', { ...snapshotOf(), tables: undefined } as never),
      ),
    ).rejects.toThrow('Snapshot is missing its tables');

    const missing = emptyTables();
    delete missing.provider;
    await expect(
      readSnapshot(
        writeSnapshotFile('missing-table.json.gz', { ...snapshotOf(), tables: missing } as never),
      ),
    ).rejects.toThrow('Snapshot table is missing: provider');

    await expect(
      readSnapshot(
        writeSnapshotFile(
          'cursor.json.gz',
          snapshotOf({
            cursor: { id: 9 },
            tables: { ...emptyTables(), indexerState: [] } as unknown as Snapshot['tables'],
          }),
        ),
      ),
    ).rejects.toThrow('Snapshot cursor does not match its IndexerState table');
  });

  it('reads a valid snapshot with no cursor field', async () => {
    const { cursor: _cursor, ...withoutCursor } = snapshotOf();
    const loaded = await readSnapshot(writeSnapshotFile('valid.json.gz', withoutCursor));
    expect(loaded.tables).toBeDefined();
    expect(loaded.cursor).toBeUndefined();
  });
});

describe('snapshot import', () => {
  it('refuses to import into a non-empty database', async () => {
    const { client } = fakeClient({ counts: { provider: 1 } });
    await expect(importSnapshot(snapshotOf(), client)).rejects.toThrow(
      'Snapshot import requires an empty database; provider is not empty',
    );
  });

  it('rejects an invalid row in a snapshot table', async () => {
    const { client } = fakeClient();
    const snapshot = snapshotOf();
    snapshot.tables.provider = [null];
    await expect(importSnapshot(snapshot, client)).rejects.toThrow(
      'Invalid row in snapshot table provider',
    );
  });

  it('restores date columns and voucher sequences', async () => {
    const { client, createMany } = fakeClient();
    const snapshot = snapshotOf();
    snapshot.tables.provider = [
      {
        address: 'GABC',
        registeredAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
      },
    ];
    snapshot.tables.voucher = [
      { id: '1', seq: '9000000000001', createdAt: '2026-01-01T00:00:00.000Z' },
    ];

    await importSnapshot(snapshot, client);

    const providerCall = createMany.mock.calls.find(([args]) => args.data[0]?.address === 'GABC');
    expect(providerCall?.[0].data[0]?.registeredAt).toBeInstanceOf(Date);
    const voucherCall = createMany.mock.calls.find(([args]) => args.data[0]?.id === '1');
    expect(voucherCall?.[0].data[0]?.seq).toBe(9000000000001n);
  });
});
