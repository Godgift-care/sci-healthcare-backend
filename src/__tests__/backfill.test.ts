import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { env } from '../env.js';
import {
  detectMissingLedgerRanges,
  enqueueBackfillJob,
  runBackfillJobs,
} from '../stellar/backfill.js';
import { Indexer } from '../stellar/indexer.js';

function fakeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger;
}

function sym(name: string): xdr.ScVal {
  return nativeToScVal(name, { type: 'symbol' });
}

function rawEvent(name: string, ledger: number) {
  return {
    id: `${name}-${ledger}`,
    contractId: env.REGISTRY_CONTRACT_ID,
    txHash: 'c'.repeat(64),
    ledger,
    ledgerClosedAt: '2026-12-01T00:00:00Z',
    topic: [sym(name)],
    value: nativeToScVal({}),
  };
}

beforeEach(async () => {
  await prisma.backfillJob.deleteMany();
  await prisma.contractEvent.deleteMany();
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

afterAll(async () => {
  await prisma.$disconnect();
});

describe('automatic gap detection and backfill (#442)', () => {
  it('derives the missing range from a persisted retention gap or the cursor', () => {
    expect(
      detectMissingLedgerRanges(
        { lastLedger: 100, gap: true, gapCursorLedger: 100, gapOldestLedger: 200 },
        250,
      ),
    ).toEqual([{ fromLedger: 101, toLedger: 199 }]);
    expect(
      detectMissingLedgerRanges(
        { lastLedger: 100, gap: false, gapCursorLedger: null, gapOldestLedger: null },
        200,
      ),
    ).toEqual([{ fromLedger: 101, toLedger: 199 }]);
    expect(
      detectMissingLedgerRanges(
        { lastLedger: 199, gap: false, gapCursorLedger: null, gapOldestLedger: null },
        200,
      ),
    ).toEqual([]);
  });

  it('does not create duplicate jobs for the same gap', async () => {
    const first = await enqueueBackfillJob(prisma, { fromLedger: 101, toLedger: 150 });
    const second = await enqueueBackfillJob(prisma, { fromLedger: 101, toLedger: 150 });
    const wider = await enqueueBackfillJob(prisma, { fromLedger: 151, toLedger: 199 });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(wider.created).toBe(false);
    const jobs = await prisma.backfillJob.findMany();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({ fromLedger: 101, toLedger: 199, status: 'pending' });
  });

  it('queues a job when the cursor falls behind retention', async () => {
    const rpcServer = {
      getHealth: vi.fn().mockResolvedValue({ oldestLedger: 200, latestLedger: 1000 }),
      getLatestLedger: vi.fn(),
      getEvents: vi.fn(),
    };
    const indexer = new Indexer(fakeLog(), {
      rpcServer: rpcServer as never,
      autoBackfill: false,
    });

    await indexer.tick();

    const jobs = await prisma.backfillJob.findMany();
    expect(jobs).toHaveLength(1);
    expect(jobs[0]).toMatchObject({
      fromLedger: 101,
      toLedger: 199,
      reason: 'retention_gap',
      status: 'pending',
    });
  });

  it('automatically drains the queued range from the archive RPC and clears the gap', async () => {
    const rpcServer = {
      getHealth: vi.fn().mockResolvedValue({ oldestLedger: 200, latestLedger: 1000 }),
      getLatestLedger: vi.fn(),
      getEvents: vi.fn(),
    };
    const archive = {
      getEvents: vi.fn().mockResolvedValue({
        events: [rawEvent('mystery_event', 120)],
        cursor: 'archive-cursor',
        latestLedger: 199,
      }),
    };
    const indexer = new Indexer(fakeLog(), {
      rpcServer: rpcServer as never,
      backfillSource: archive as never,
    });

    await indexer.tick();

    const state = await prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } });
    expect(state.lastLedger).toBe(199);
    expect(state.gap).toBe(false);
    expect(state.gapOldestLedger).toBeNull();
    const job = await prisma.backfillJob.findFirstOrThrow();
    expect(job.status).toBe('completed');
    expect(job.completedAt).not.toBeNull();
    expect(await prisma.contractEvent.count({ where: { id: 'mystery_event-120' } })).toBe(1);
  });

  it('keeps a failed job pending for a later attempt', async () => {
    await enqueueBackfillJob(prisma, { fromLedger: 101, toLedger: 120 });
    const archive = {
      getEvents: vi.fn().mockRejectedValue(new Error('archive unavailable')),
    };
    const result = await runBackfillJobs({
      db: prisma,
      source: archive as never,
      contractIds: [env.REGISTRY_CONTRACT_ID],
      applyEvent: vi.fn(),
      log: fakeLog(),
    });

    expect(result.failed).toBe(1);
    const job = await prisma.backfillJob.findFirstOrThrow();
    expect(job.status).toBe('pending');
    expect(job.attempts).toBe(1);
    expect(job.lastError).toContain('archive unavailable');
  });
});
