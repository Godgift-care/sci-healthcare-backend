import { mkdtemp, rm } from 'node:fs/promises';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type { rpc } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prisma } from '../db.js';
import { checkpointFile, createCheckpoint, rewindToCheckpoint } from '../lib/checkpoint.js';
import { exportSnapshot, SNAPSHOT_TABLES } from '../lib/snapshot.js';
import type { RecordedPage } from '../scripts/record-rpc-fixtures.js';
import { Indexer } from '../stellar/indexer.js';

const FIXTURES = path.resolve(fileURLToPath(import.meta.url), '../fixtures/rpc-replay');
const events = ['page-1.json', 'page-2.json'].flatMap(
  (name) =>
    (JSON.parse(readFileSync(path.join(FIXTURES, name), 'utf8')) as RecordedPage).response
      .events as unknown as { ledger: number }[],
);
const ledgers = events.map((e) => e.ledger);
const TIP = Math.max(...ledgers);
/** A ledger part-way through the recording. */
const MIDDLE = ledgers.sort((a, b) => a - b)[Math.floor(ledgers.length / 2)]! - 1;

const silent = { info() {}, warn() {}, error() {}, debug() {} } as unknown as FastifyBaseLogger;

async function indexTo(tip: number): Promise<number> {
  const rpcServer = {
    getHealth: async () => ({ oldestLedger: 1, latestLedger: tip }),
    getLatestLedger: async () => ({ sequence: tip }),
    getEvents: async (opts: { startLedger?: number; cursor?: string }) => ({
      events: opts.cursor
        ? []
        : events.filter((e) => e.ledger >= opts.startLedger! && e.ledger <= tip),
      latestLedger: tip,
    }),
  } as unknown as Pick<rpc.Server, 'getEvents' | 'getLatestLedger' | 'getHealth'>;
  return new Indexer(silent, { rpcServer, pageSize: 100 }).tick();
}

async function clearAll() {
  const models = prisma as unknown as Record<string, { deleteMany: () => Promise<unknown> }>;
  // Children before parents.
  for (const table of [...SNAPSHOT_TABLES].reverse()) await models[table]!.deleteMany();
}

async function readModel() {
  const { tables } = await exportSnapshot();
  return JSON.stringify(
    Object.entries(tables)
      .filter(([table]) => table !== 'indexerState')
      .map(([table, rows]) => {
        // A re-indexed webhook delivery is a new row: same content, new id and clock.
        const skip = new Set(['updatedAt']);
        if (table === 'webhookDelivery') {
          for (const key of ['id', 'createdAt', 'nextAttemptAt']) skip.add(key);
        }
        return [
          table,
          rows
            .map((row) =>
              JSON.stringify(row, (key, value: unknown) => (skip.has(key) ? undefined : value)),
            )
            .sort(),
        ];
      }),
  );
}

const cursor = async () =>
  (await prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } })).lastLedger;
const pause = (paused: boolean) =>
  prisma.indexerState.update({
    where: { id: 1 },
    data: { paused, leaseOwner: null, leaseExpiresAt: null },
  });

let dir: string;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), 'checkpoint-'));
  await clearAll();
  await prisma.indexerState.create({ data: { id: 1, lastLedger: 99 } });
});

afterAll(async () => {
  await clearAll();
  await rm(dir, { recursive: true, force: true });
});

describe('indexer checkpoints (#425)', () => {
  it('rewinds to a checkpoint and re-indexes to the same state', async () => {
    expect(await indexTo(MIDDLE)).toBeGreaterThan(0);

    await expect(createCheckpoint('mid', dir)).rejects.toThrow('Pause the indexer');
    await pause(true);
    expect(await createCheckpoint('mid', dir)).toMatchObject({ ledger: MIDDLE });
    await expect(createCheckpoint('mid', dir)).rejects.toThrow('already exists');
    const atCheckpoint = await readModel();

    await pause(false);
    expect(await indexTo(TIP)).toBeGreaterThan(0);
    const atTip = await readModel();
    expect(atTip).not.toBe(atCheckpoint);

    await expect(rewindToCheckpoint('mid', dir)).rejects.toThrow('Pause the indexer');
    await pause(true);
    expect(await rewindToCheckpoint('mid', dir)).toEqual({ ledger: MIDDLE });
    expect(await cursor()).toBe(MIDDLE);
    expect(await readModel()).toBe(atCheckpoint);

    await pause(false);
    await indexTo(TIP);
    expect(await cursor()).toBe(TIP);
    expect(await readModel()).toBe(atTip);
  });

  it('leaves the read model alone when the checkpoint is missing', async () => {
    await pause(true);
    const before = await readModel();
    await expect(rewindToCheckpoint('nope', dir)).rejects.toThrow();
    expect(await readModel()).toBe(before);
  });

  it('refuses names that would leave the checkpoint directory', () => {
    for (const name of ['../x', 'a/b', '', '.hidden']) {
      expect(() => checkpointFile(name, dir)).toThrow('checkpoint name');
    }
  });
});
