import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { env } from '../env.js';
import { registry } from '../lib/metrics.js';
import { server } from '../stellar/client.js';
import { Indexer, nextDelay, RETENTION_EDGE_MARGIN_LEDGERS } from '../stellar/indexer.js';
import { collectEvents } from '../stellar/paging.js';
import type { ReconcileResult } from '../stellar/reconcile.js';

vi.mock('../stellar/paging.js', () => ({
  collectEvents: vi.fn(),
}));

const TX_HASH = 'b'.repeat(64);

function sym(s: string): xdr.ScVal {
  return nativeToScVal(s, { type: 'symbol' });
}

function rawEvent(
  name: string,
  ledger = 101,
  data: Record<string, unknown> = {},
  topics: xdr.ScVal[] = [],
) {
  return {
    id: `${name}-${ledger}`,
    contractId: env.REGISTRY_CONTRACT_ID,
    txHash: TX_HASH,
    ledger,
    ledgerClosedAt: '2026-10-01T00:00:00Z',
    topic: [sym(name), ...topics],
    value: nativeToScVal(data),
  };
}

function fakeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger & {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
    error: ReturnType<typeof vi.fn>;
  };
}

function stubEvents(events: ReturnType<typeof rawEvent>[], throughLedger: number): void {
  vi.mocked(collectEvents).mockResolvedValue({
    events,
    throughLedger,
    hasMore: false,
  } as never);
}

beforeEach(async () => {
  vi.mocked(collectEvents).mockReset();
  // A held unknown event opens a pending contract upgrade (#483), which the
  // next indexer warns about on its first poll; each test starts without one.
  await prisma.contractUpgrade.deleteMany();
  await prisma.unhandledEvent.deleteMany();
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

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await prisma.$disconnect();
});

describe('indexer logs', () => {
  it('warns once per process for an unknown event name', async () => {
    stubEvents([rawEvent('mystery_event'), rawEvent('mystery_event', 102)], 102);
    const log = fakeLog();
    const indexer = new Indexer(log);

    await indexer.tick();
    await indexer.tick();

    const unknown = log.warn.mock.calls.filter(
      ([ctx]) => (ctx as { event?: string }).event === 'mystery_event',
    );
    expect(unknown).toHaveLength(1);
    expect(unknown[0]![0]).toMatchObject({
      event: 'mystery_event',
      txHash: TX_HASH,
      ledger: 101,
      unknownEventNames: 1,
    });
  });

  it('stays quiet for known events that are not projected', async () => {
    stubEvents([rawEvent('initialized'), rawEvent('minter_changed', 102)], 102);
    const log = fakeLog();

    await new Indexer(log).tick();

    expect(log.warn).not.toHaveBeenCalled();
  });

  it('includes tx hash and ledger when an event is skipped', async () => {
    stubEvents([rawEvent('provider_status_changed', 101, { status: 1 })], 101);
    const log = fakeLog();

    await new Indexer(log).tick();

    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({
        event: 'provider_status_changed',
        id: 'provider_status_changed-101',
        txHash: TX_HASH,
        ledger: 101,
        err: expect.any(Error),
      }),
      'event skipped',
    );
  });
});

describe('indexer lag metric (#440)', () => {
  it('sets indexer_lag_ledgers to the chain tip minus the processed ledger', async () => {
    stubEvents([], 150);
    await new Indexer(fakeLog()).tick();

    const metric = await registry.getSingleMetricAsString('indexer_lag_ledgers');
    // getHealth stubs the tip at 1000 and the cycle processed through 150.
    expect(metric).toMatch(/indexer_lag_ledgers 850/);
  });
});

describe('RPC retention gap', () => {
  it('passes the configured page size to RPC event collection', async () => {
    stubEvents([], 100);
    await new Indexer(fakeLog(), { pageSize: 25 }).tick();

    expect(collectEvents).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ pageSize: 25 }),
    );
  });

  it('marks the indexer as degraded when cursor is older than oldestLedger', async () => {
    vi.spyOn(server, 'getHealth').mockResolvedValue({
      oldestLedger: 200,
      latestLedger: 1000,
    } as never);
    stubEvents([], 100);
    const log = fakeLog();
    const indexer = new Indexer(log);

    await indexer.tick();

    const state = await prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } });
    expect(state.gap).toBe(true);
    expect(state.gapOldestLedger).toBe(200);
    expect(state.gapCursorLedger).toBe(100);
    expect(log.error).toHaveBeenCalledWith(
      expect.objectContaining({ startLedger: 101, oldestLedger: 200 }),
      expect.stringContaining('retention window'),
    );
  });

  it('accepts the gap and reads from inside the retention window when the operator opts in', async () => {
    vi.spyOn(server, 'getHealth').mockResolvedValue({
      oldestLedger: 200,
      latestLedger: 1000,
    } as never);
    stubEvents([], 100);
    const saved = env.INDEXER_ACCEPT_RETENTION_GAP;
    (env as { INDEXER_ACCEPT_RETENTION_GAP: string }).INDEXER_ACCEPT_RETENTION_GAP = 'true';
    try {
      const log = fakeLog();
      await new Indexer(log).tick();

      // A margin past the edge, so the advancing edge cannot overtake the
      // cursor again before the read; and the read happens in the same poll.
      const resumeFrom = 200 + RETENTION_EDGE_MARGIN_LEDGERS;
      expect(collectEvents).toHaveBeenCalledWith(
        expect.anything(),
        expect.objectContaining({ startLedger: resumeFrom }),
      );
      const state = await prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } });
      expect(state.gap).toBe(false);
      expect(state.lastLedger).toBe(resumeFrom - 1);
      expect(state.gapOldestLedger).toBeNull();
      expect(log.warn).toHaveBeenCalledWith(
        expect.objectContaining({ skippedFrom: 101, skippedTo: resumeFrom - 1, resumeFrom }),
        expect.stringContaining('accepted RPC retention gap'),
      );
      expect(log.error).not.toHaveBeenCalledWith(
        expect.anything(),
        expect.stringContaining('retention window'),
      );
    } finally {
      (env as { INDEXER_ACCEPT_RETENTION_GAP: string }).INDEXER_ACCEPT_RETENTION_GAP = saved;
    }
  });

  it('logs the gap error only once', async () => {
    vi.spyOn(server, 'getHealth').mockResolvedValue({
      oldestLedger: 200,
      latestLedger: 1000,
    } as never);
    stubEvents([], 100);
    const log = fakeLog();
    const indexer = new Indexer(log);

    await indexer.tick();
    await indexer.tick();

    const gapErrors = log.error.mock.calls.filter(
      ([, msg]) => typeof msg === 'string' && msg.includes('retention window'),
    );
    expect(gapErrors).toHaveLength(1);
  });
});

describe('single-writer lease', () => {
  it('logs standby and polls nothing while another indexer is active', async () => {
    stubEvents([], 100);
    const activeLog = fakeLog();
    const standbyLog = fakeLog();
    const active = new Indexer(activeLog);
    const standby = new Indexer(standbyLog);

    try {
      await active.start();
      await standby.start();

      expect(activeLog.info).toHaveBeenCalledWith(
        expect.objectContaining({ owner: expect.any(String) }),
        'indexer lease acquired; this instance is active',
      );
      expect(standbyLog.info).toHaveBeenCalledWith(
        expect.objectContaining({ owner: expect.any(String) }),
        'another indexer holds the lease; standing by',
      );
      expect(collectEvents).not.toHaveBeenCalled();
    } finally {
      await active.stop();
      await standby.stop();
    }
  });

  it('frees the lease for a peer on graceful stop', async () => {
    const first = new Indexer(fakeLog());
    const peerLog = fakeLog();
    const peer = new Indexer(peerLog);

    await first.start();
    await first.stop();
    await peer.start();
    try {
      expect(peerLog.info).toHaveBeenCalledWith(
        expect.objectContaining({ owner: expect.any(String) }),
        'indexer lease acquired; this instance is active',
      );
    } finally {
      await peer.stop();
    }
  });
});

describe('scheduled reconciliation', () => {
  const result: ReconcileResult = {
    checked: 1,
    matched: 1,
    mismatched: 0,
    missingOnChain: 0,
    fixed: 0,
    errors: 0,
    openMismatches: 0,
    lastVoucherId: '1',
  };

  it('runs after the indexed poll only under the lease and waits through shutdown', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date(0));
    stubEvents([], 101);

    let finishReconcile!: (value: ReconcileResult) => void;
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    const activeRunner = vi.fn(
      () =>
        new Promise<ReconcileResult>((resolve) => {
          finishReconcile = resolve;
          markStarted();
        }),
    );
    const standbyRunner = vi.fn(async () => result);
    const active = new Indexer(fakeLog(), {
      reconcileIntervalMs: 1,
      reconciliationRunner: activeRunner,
    });
    const standby = new Indexer(fakeLog(), {
      reconcileIntervalMs: 1,
      reconciliationRunner: standbyRunner,
    });

    try {
      vi.setSystemTime(new Date(2));
      const activeCycle = active['cycle']();
      await started;
      const pollsBeforeBlockedTick = vi.mocked(collectEvents).mock.calls.length;

      await standby['cycle']();
      await active.tick();

      expect(standbyRunner).not.toHaveBeenCalled();
      expect(vi.mocked(collectEvents)).toHaveBeenCalledTimes(pollsBeforeBlockedTick);

      let stopped = false;
      const stopping = active.stop().then(() => {
        stopped = true;
      });
      await Promise.resolve();
      expect(stopped).toBe(false);

      finishReconcile(result);
      await Promise.all([activeCycle, stopping]);
      expect(stopped).toBe(true);
    } finally {
      finishReconcile?.(result);
      await Promise.all([active.stop(), standby.stop()]);
      vi.useRealTimers();
    }
  });
});

describe('backoff after RPC failures', () => {
  const failing = (): void => {
    vi.mocked(collectEvents).mockRejectedValue(new Error('rpc unavailable'));
  };

  it('reports one error for a failure streak, not one per attempt', async () => {
    failing();
    const log = fakeLog();
    const indexer = new Indexer(log);

    await indexer.tick();
    await indexer.tick();
    await indexer.tick();

    const pollErrors = log.error.mock.calls.filter(([, msg]) => msg === 'indexer poll failed');
    expect(pollErrors).toHaveLength(1);
    expect(indexer.failureStreak).toBe(3);
  });

  it('backs off further with every failure, up to the cap', async () => {
    failing();
    const indexer = new Indexer(fakeLog());

    await indexer.tick();
    const first = nextDelay(indexer.failureStreak, 1000, 60_000, () => 0);
    await indexer.tick();
    const second = nextDelay(indexer.failureStreak, 1000, 60_000, () => 0);

    expect(second).toBeGreaterThan(first);
  });

  it('resets the backoff after a cycle that works', async () => {
    failing();
    const log = fakeLog();
    const indexer = new Indexer(log);

    await indexer.tick();
    await indexer.tick();
    expect(indexer.failureStreak).toBe(2);

    stubEvents([], 150);
    await indexer.tick();

    expect(indexer.failureStreak).toBe(0);
    expect(log.info).toHaveBeenCalledWith({ afterFailures: 2 }, 'indexer recovered');
  });

  it('reports the next failure streak again once it has recovered', async () => {
    failing();
    const log = fakeLog();
    const indexer = new Indexer(log);

    await indexer.tick();
    stubEvents([], 150);
    await indexer.tick();
    failing();
    await indexer.tick();

    const pollErrors = log.error.mock.calls.filter(([, msg]) => msg === 'indexer poll failed');
    expect(pollErrors).toHaveLength(2);
  });

  it('stops backing off once it is only standing by for the lease', async () => {
    failing();
    const holder = new Indexer(fakeLog());
    const standby = new Indexer(fakeLog());

    try {
      // A streak built up while this instance was the one polling...
      await standby.tick();
      expect(standby.failureStreak).toBe(1);

      // ...and then another instance takes the cursor. A full cycle is the
      // only thing that decides standby, so it is driven directly here.
      await holder.start();
      await standby['cycle']();

      // Waiting for a lease attempts no RPC call, so it is not a failure
      // and must not leave this instance retrying a minute apart.
      expect(standby.failureStreak).toBe(0);
    } finally {
      await standby.stop();
      await holder.stop();
    }
  });

  it('does not treat a healthy poll as a failure', async () => {
    stubEvents([], 150);
    const indexer = new Indexer(fakeLog());

    await indexer.tick();

    expect(indexer.failureStreak).toBe(0);
  });
});

describe('faucet drips', () => {
  const WALLET = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
  const OTHER_WALLET = 'GDOOCNK2HL6TB2Y7FDYNNMG4GTM2PNPY4XCTWG2INFPYYVA66FCPZKBK';

  function drip(wallet: string, ledger: number, amount = 100000000n) {
    return rawEvent('dripped', ledger, { amount }, [Address.fromString(wallet).toScVal()]);
  }

  beforeEach(async () => {
    await prisma.faucetDrip.deleteMany();
  });

  it('records the wallet and amount from a drip', async () => {
    stubEvents([drip(WALLET, 101)], 101);

    await new Indexer(fakeLog()).tick();

    const rows = await prisma.faucetDrip.findMany();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: 'dripped-101',
      wallet: WALLET,
      amount: '100000000',
      ledger: 101,
    });
  });

  it('counts one drip per event id, so a replay does not inflate the total', async () => {
    stubEvents([drip(WALLET, 101)], 101);
    const indexer = new Indexer(fakeLog());

    await indexer.tick();
    await prisma.indexerState.update({ where: { id: 1 }, data: { lastLedger: 100 } });
    await indexer.tick();

    expect(await prisma.faucetDrip.count()).toBe(1);
  });

  it('keeps separate rows per wallet and per drip', async () => {
    stubEvents([drip(WALLET, 101), drip(WALLET, 102), drip(OTHER_WALLET, 103)], 103);

    await new Indexer(fakeLog()).tick();

    expect(await prisma.faucetDrip.count()).toBe(3);
    const wallets = await prisma.faucetDrip.groupBy({ by: ['wallet'] });
    expect(wallets).toHaveLength(2);
  });

  it('is not a warned-about unknown event', async () => {
    stubEvents([drip(WALLET, 101)], 101);
    const log = fakeLog();

    await new Indexer(log).tick();

    expect(log.warn).not.toHaveBeenCalled();
  });

  it('dead-letters a drip whose wallet did not decode', async () => {
    const broken = rawEvent('dripped', 104, { amount: 1n });
    stubEvents([broken], 104);
    const log = fakeLog();

    await new Indexer(log).tick();

    expect(await prisma.faucetDrip.count()).toBe(0);
    expect(await prisma.failedEvent.count({ where: { id: 'dripped-104' } })).toBe(1);
    await prisma.failedEvent.deleteMany({ where: { id: 'dripped-104' } });
  });
});

describe('graceful shutdown', () => {
  /** A cycle that blocks in collectEvents until the test releases it. */
  function blockPoll(): { finish: () => void } {
    let finish!: () => void;
    vi.mocked(collectEvents).mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = () => resolve({ events: [], throughLedger: 150, hasMore: false } as never);
        }) as never,
    );
    return { finish: () => finish() };
  }

  it('waits for the cycle in flight before releasing the lease', async () => {
    const poll = blockPoll();
    const log = fakeLog();
    const indexer = new Indexer(log, { shutdownTimeoutMs: 5_000 });

    await indexer.start();
    const cycle = indexer['cycle']();
    await vi.waitFor(() => expect(collectEvents).toHaveBeenCalled());

    let stopped = false;
    const stopping = indexer.stop().then(() => {
      stopped = true;
    });

    // The cycle is still writing; stop() must not resolve yet.
    await new Promise((resolve) => setTimeout(resolve, 25));
    expect(stopped).toBe(false);
    expect(log.info).toHaveBeenCalledWith(
      { timeoutMs: 5_000 },
      'waiting for the current indexer cycle to finish',
    );

    poll.finish();
    await cycle;
    await stopping;

    expect(stopped).toBe(true);
    expect(log.info).toHaveBeenCalledWith('current indexer cycle finished; shutting down');

    // The cycle committed its cursor and the lease is free for the instance
    // that replaces this one.
    const state = await prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } });
    expect(state.lastLedger).toBe(150);
    expect(state.leaseOwner).toBeNull();
    expect(state.leaseExpiresAt).toBeNull();
  });

  it('is safe to call stop() more than once', async () => {
    const indexer = new Indexer(fakeLog(), { shutdownTimeoutMs: 5_000 });
    await indexer.start();

    await Promise.all([indexer.stop(), indexer.stop()]);

    const state = await prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } });
    expect(state.leaseOwner).toBeNull();
  });

  it('gives up after the shutdown timeout instead of hanging the deploy', async () => {
    const poll = blockPoll();
    const log = fakeLog();
    const indexer = new Indexer(log, { shutdownTimeoutMs: 10 });

    await indexer.start();
    const cycle = indexer['cycle']();
    await vi.waitFor(() => expect(collectEvents).toHaveBeenCalled());

    await indexer.stop();

    expect(log.error).toHaveBeenCalledWith(
      { timeoutMs: 10 },
      expect.stringContaining('leaving the lease to expire'),
    );

    // The lease stays held on purpose: the abandoned cycle may still commit,
    // and a peer taking the cursor meanwhile is the race the lease prevents.
    const state = await prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } });
    expect(state.leaseOwner).not.toBeNull();

    poll.finish();
    await cycle;
  });
});

describe('structured indexer health logs (#492)', () => {
  function healthCalls(log: ReturnType<typeof fakeLog>) {
    return log.info.mock.calls.filter(([, msg]) => msg === 'indexer health');
  }

  it('emits the first completed cycle with processed rate, queue depth and cursor', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(100_000);
    stubEvents([rawEvent('initialized', 101)], 101);
    const log = fakeLog();
    const indexer = new Indexer(log, { healthIntervalMs: 1_000 });

    await indexer.tick();

    const calls = healthCalls(log);
    expect(calls).toHaveLength(1);
    expect(calls[0]![0]).toMatchObject({
      event: 'indexer_health',
      processedRate: 1,
      processed: 1,
      queueDepth: 899,
      lagLedgers: 899,
      errorCount: 0,
      intervalMs: 1_000,
      cursorLedger: 101,
      latestLedger: 1000,
      failureStreak: 0,
    });
  });

  it('emits only after the interval and reports the elapsed window', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(100_000);
    stubEvents([], 101);
    const log = fakeLog();
    const indexer = new Indexer(log, { healthIntervalMs: 1_000 });

    await indexer.tick();
    expect(healthCalls(log)).toHaveLength(1);

    await indexer.tick();
    expect(healthCalls(log)).toHaveLength(1);

    now.mockReturnValue(102_000);
    stubEvents([rawEvent('initialized', 102)], 102);
    await indexer.tick();

    const calls = healthCalls(log);
    expect(calls).toHaveLength(2);
    expect(calls[1]![0]).toMatchObject({
      processedRate: 0.5,
      processed: 1,
      intervalMs: 2_000,
      cursorLedger: 102,
    });
  });

  it('reports zero queue depth when the indexer is caught up', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(100_000);
    await prisma.indexerState.update({ where: { id: 1 }, data: { lastLedger: 1000 } });
    const log = fakeLog();
    const indexer = new Indexer(log, { healthIntervalMs: 1_000 });

    await indexer.tick();

    expect(healthCalls(log)[0]![0]).toMatchObject({
      queueDepth: 0,
      cursorLedger: 1000,
      latestLedger: 1000,
    });
    expect(collectEvents).not.toHaveBeenCalled();
  });

  it('counts skipped events and failed cycles as errors', async () => {
    vi.spyOn(Date, 'now').mockReturnValue(100_000);
    stubEvents([rawEvent('provider_status_changed', 101, { status: 1 })], 101);
    const skippedLog = fakeLog();
    await new Indexer(skippedLog, { healthIntervalMs: 1_000 }).tick();
    expect(healthCalls(skippedLog)[0]![0]).toMatchObject({ errorCount: 1 });

    vi.mocked(collectEvents).mockRejectedValue(new Error('rpc down'));
    const failedLog = fakeLog();
    await new Indexer(failedLog, { healthIntervalMs: 1_000 }).tick();
    expect(healthCalls(failedLog)[0]![0]).toMatchObject({
      errorCount: 1,
      failureStreak: 1,
    });
  });
});
