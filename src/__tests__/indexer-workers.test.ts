import { Keypair, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { env } from '../env.js';
import { server } from '../stellar/client.js';
import { Indexer } from '../stellar/indexer.js';
import { collectEvents } from '../stellar/paging.js';
import {
  DecodeWorkerPool,
  decodeRawEventsInline,
  splitIntoChunks,
} from '../stellar/worker-pool.js';

vi.mock('../stellar/paging.js', () => ({
  collectEvents: vi.fn(),
}));

const TX_HASH = 'e'.repeat(64);

function sym(value: string): xdr.ScVal {
  return nativeToScVal(value, { type: 'symbol' });
}

function registration(address: string, ledger: number) {
  return {
    id: `reg-${address}`,
    contractId: env.REGISTRY_CONTRACT_ID,
    txHash: TX_HASH,
    ledger,
    ledgerClosedAt: '2026-10-01T00:00:00Z',
    topic: [sym('provider_registered'), nativeToScVal(address, { type: 'address' })],
    value: nativeToScVal({ name: 'Worker Clinic', country: 'NG', registered_at: 1_700_000_000 }),
  };
}

function fakeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger & { warn: ReturnType<typeof vi.fn> };
}

beforeEach(async () => {
  vi.mocked(collectEvents).mockReset();
  vi.spyOn(server, 'getHealth').mockResolvedValue({
    oldestLedger: 1,
    latestLedger: 1000,
  } as never);
  await prisma.indexerState.upsert({
    where: { id: 1 },
    create: { id: 1, lastLedger: 100 },
    update: {
      lastLedger: 100,
      leaseOwner: null,
      leaseExpiresAt: null,
      gap: false,
      gapOldestLedger: null,
      gapCursorLedger: null,
    },
  });
});

afterEach(async () => {
  vi.restoreAllMocks();
  await prisma.provider.deleteMany({ where: { name: 'Worker Clinic' } });
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('worker pool helpers (#438)', () => {
  it('splits work into contiguous chunks and keeps every item', () => {
    expect(splitIntoChunks([], 4)).toEqual([]);
    expect(splitIntoChunks([1, 2, 3, 4, 5], 2)).toEqual([
      [1, 2, 3],
      [4, 5],
    ]);
    expect(splitIntoChunks([1, 2], 5)).toEqual([[1], [2]]);
    expect(splitIntoChunks([1, 2, 3], 5)).toEqual([[1], [2], [3]]);
  });

  it('decodes inline without starting a worker when concurrency is one', async () => {
    const events = [registration(Keypair.random().publicKey(), 101)];
    const decoded = await new DecodeWorkerPool({ workers: 1 }).decode(events as never[]);
    expect(decoded).toHaveLength(1);
    expect(decoded[0]).toMatchObject({ name: 'provider_registered', ledger: 101 });
  });

  it('decodes a batch across worker threads in input order and skips bad events', async () => {
    const first = Keypair.random().publicKey();
    const second = Keypair.random().publicKey();
    const third = Keypair.random().publicKey();
    const events = [
      registration(first, 101),
      registration(second, 102),
      // A missing string event name makes decodeEvent return null without failing the batch.
      { ...registration(third, 103), topic: [nativeToScVal(7)] },
      registration(third, 104),
    ];
    const log = fakeLog();
    const pool = new DecodeWorkerPool({ workers: 2, log });
    try {
      const decoded = await pool.decode(events as never[]);
      expect(decoded.map((event) => event?.ledger ?? null)).toEqual([101, 102, null, 104]);
      // The worker path succeeded, so no fallback warning was logged.
      expect(log.warn).not.toHaveBeenCalled();
      expect(
        decodeRawEventsInline(events as never[]).map((event) => event?.ledger ?? null),
      ).toEqual([101, 102, null, 104]);
    } finally {
      await pool.close();
    }
  });

  it('falls back to inline decoding when the worker module cannot start', async () => {
    const event = registration(Keypair.random().publicKey(), 101);
    const log = fakeLog();
    const pool = new DecodeWorkerPool({
      workers: 2,
      log,
      workerSource: 'throw new Error("broken worker script");',
    });
    try {
      const decoded = await pool.decode([event, event] as never[]);
      expect(decoded).toHaveLength(2);
      expect(decoded[0]?.name).toBe('provider_registered');
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ workers: 2 }),
        expect.stringContaining('falling back to inline decoding'),
      );
    } finally {
      await pool.close();
    }
  });
});

describe('Indexer with decode workers (#438)', () => {
  it('projects events decoded by a worker pool in order', async () => {
    const first = Keypair.random().publicKey();
    const second = Keypair.random().publicKey();
    vi.mocked(collectEvents).mockResolvedValue({
      events: [registration(first, 101), registration(second, 102)],
      throughLedger: 102,
      hasMore: false,
    } as never);
    const log = fakeLog();
    const indexer = new Indexer(log, { workers: 2 });
    try {
      expect(indexer.workerConcurrency).toBe(2);
      const applied = await indexer.tick();
      expect(applied).toBe(2);
      const providers = await prisma.provider.findMany({
        where: { address: { in: [first, second] } },
        orderBy: { address: 'asc' },
      });
      expect(providers).toHaveLength(2);
      const state = await prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } });
      expect(state.lastLedger).toBe(102);
      expect(
        log.warn.mock.calls.some(
          ([, msg]) => typeof msg === 'string' && msg.includes('falling back to inline decoding'),
        ),
      ).toBe(false);
    } finally {
      await indexer.stop();
    }
  });

  it('decodes events identically through the inline path', async () => {
    const address = Keypair.random().publicKey();
    vi.mocked(collectEvents).mockResolvedValue({
      events: [registration(address, 101)],
      throughLedger: 101,
      hasMore: false,
    } as never);
    const indexer = new Indexer(fakeLog(), { workers: 1 });
    const applied = await indexer.tick();
    expect(applied).toBe(1);
    const provider = await prisma.provider.findUnique({ where: { address } });
    expect(provider?.name).toBe('Worker Clinic');
    await indexer.stop();
  });
});
