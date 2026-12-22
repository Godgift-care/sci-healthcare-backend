import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const waitForDatabase = vi.fn<() => Promise<void>>();
const disconnect = vi.fn<() => Promise<void>>();
const mockPrisma = {
  indexerState: {
    findUnique: vi.fn(),
    update: vi.fn(),
    upsert: vi.fn(),
  },
  reconcileMismatch: {
    count: vi.fn(),
  },
  $disconnect: vi.fn<() => Promise<void>>(),
};

vi.mock('../db.js', () => ({
  prisma: mockPrisma,
  disconnect,
  waitForDatabase,
}));

const backfillDailyStats = vi.fn();
vi.mock('../lib/daily-stats.js', () => ({ backfillDailyStats }));

const purgeExpiredOperationalData = vi.fn();
const pruneContractEvents = vi.fn();
vi.mock('../lib/retention.js', () => ({
  purgeExpiredOperationalData,
  pruneContractEvents,
}));

const listFailed = vi.fn();
const showFailed = vi.fn();
const retryFailed = vi.fn();
const recordFailure = vi.fn();
vi.mock('../stellar/failed.js', () => ({
  listFailed,
  showFailed,
  retryFailed,
  recordFailure,
}));

const verifyReferentialIntegrity = vi.fn();
vi.mock('../lib/referential-integrity.js', () => ({
  verifyReferentialIntegrity,
}));

const writeSnapshot = vi.fn();
const readSnapshot = vi.fn();
const importSnapshot = vi.fn();
vi.mock('../lib/snapshot.js', () => ({
  writeSnapshot,
  readSnapshot,
  importSnapshot,
}));

const reconcile = vi.fn();
const readVoucherFromChain = vi.fn();
const readVoucherOptionsFromChain = vi.fn();
vi.mock('../stellar/reconcile.js', () => ({
  reconcile,
  readVoucherFromChain,
  readVoucherOptionsFromChain,
}));

const reconcileRegistry = vi.fn();
vi.mock('../stellar/reconcile-registry.js', () => ({
  reconcileRegistry,
}));

const getHealth = vi.fn();
vi.mock('../stellar/client.js', () => ({
  server: { getHealth },
}));

const collectEvents = vi.fn();
vi.mock('../stellar/paging.js', () => ({ collectEvents }));

const decodeEvent = vi.fn();
vi.mock('../stellar/events.js', () => ({ decodeEvent, TOPIC_FIELDS: {} }));

const createServer = vi.fn();
vi.mock('../stellar/rpc-pool.js', () => ({ createServer }));

const indexerStart = vi.fn();
const indexerStop = vi.fn();
const indexerApplyEvent = vi.fn();
vi.mock('../stellar/indexer.js', () => ({
  Indexer: class MockIndexer {
    start = indexerStart;
    stop = indexerStop;
    applyEvent = indexerApplyEvent;
  },
}));

const webhookStart = vi.fn();
const webhookStop = vi.fn();
vi.mock('../lib/webhooks.js', () => ({
  WebhookDispatcher: class MockWebhookDispatcher {
    start = webhookStart;
    stop = webhookStop;
  },
}));

const appListen = vi.fn();
const appClose = vi.fn();
const buildApp = vi.fn();
vi.mock('../app.js', () => ({ buildApp }));

const startTracingIfConfigured = vi.fn();
vi.mock('../tracing.js', () => ({ startTracingIfConfigured }));

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 15));

describe('CLI operator scripts and index entrypoint', () => {
  const originalArgv = process.argv;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  let logSpy: ReturnType<typeof vi.spyOn>;
  let errSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    vi.resetModules();
    vi.clearAllMocks();
    process.argv = ['node', 'script.js'];
    process.exitCode = undefined;
    waitForDatabase.mockResolvedValue(undefined);
    disconnect.mockResolvedValue(undefined);
    mockPrisma.$disconnect.mockResolvedValue(undefined);
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
    errSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.argv = originalArgv;
    process.exitCode = undefined;
    exitSpy.mockRestore();
    logSpy.mockRestore();
    errSpy.mockRestore();
  });

  it('runs failed-list in success and error cases', async () => {
    listFailed.mockResolvedValueOnce([{ id: 'evt-1' }]);
    await import('../scripts/failed-list.js');
    await flush();
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify([{ id: 'evt-1' }], null, 2));
    expect(disconnect).toHaveBeenCalledTimes(1);

    vi.resetModules();
    listFailed.mockRejectedValueOnce(new Error('db down'));
    await import('../scripts/failed-list.js');
    await flush();
    expect(errSpy).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });

  it('runs failed-show for usage error, missing row, found row and failure', async () => {
    await import('../scripts/failed-show.js');
    await flush();
    expect(process.exitCode).toBe(2);

    vi.resetModules();
    process.exitCode = undefined;
    process.argv = ['node', 'failed-show.js', 'missing-id'];
    showFailed.mockResolvedValueOnce(null);
    await import('../scripts/failed-show.js');
    await flush();
    expect(process.exitCode).toBe(1);

    vi.resetModules();
    process.exitCode = undefined;
    process.argv = ['node', 'failed-show.js', 'evt-1'];
    showFailed.mockResolvedValueOnce({ id: 'evt-1', name: 'voucher_created' });
    await import('../scripts/failed-show.js');
    await flush();
    expect(logSpy).toHaveBeenCalledWith(
      JSON.stringify({ id: 'evt-1', name: 'voucher_created' }, null, 2),
    );

    vi.resetModules();
    process.exitCode = undefined;
    process.argv = ['node', 'failed-show.js', 'evt-err'];
    showFailed.mockRejectedValueOnce(new Error('boom'));
    await import('../scripts/failed-show.js');
    await flush();
    expect(process.exitCode).toBe(1);
  });

  it('runs indexer-pause and indexer-resume for existing and missing state', async () => {
    mockPrisma.indexerState.findUnique.mockResolvedValueOnce({ id: 1, lastLedger: 42 });
    mockPrisma.indexerState.update.mockResolvedValueOnce({ id: 1, paused: true });
    await import('../scripts/indexer-pause.js');
    await flush();
    expect(logSpy).toHaveBeenCalledWith('Indexer paused at ledger 42');

    vi.resetModules();
    process.exitCode = undefined;
    mockPrisma.indexerState.findUnique.mockResolvedValueOnce(null);
    await import('../scripts/indexer-pause.js');
    await flush();
    expect(process.exitCode).toBe(1);

    vi.resetModules();
    process.exitCode = undefined;
    mockPrisma.indexerState.findUnique.mockResolvedValueOnce({ id: 1, lastLedger: 42 });
    mockPrisma.indexerState.update.mockResolvedValueOnce({ id: 1, paused: false });
    await import('../scripts/indexer-resume.js');
    await flush();
    expect(logSpy).toHaveBeenCalledWith('Indexer resumed at ledger 42');

    vi.resetModules();
    process.exitCode = undefined;
    mockPrisma.indexerState.findUnique.mockResolvedValueOnce(null);
    await import('../scripts/indexer-resume.js');
    await flush();
    expect(process.exitCode).toBe(1);
  });

  it('runs backfill-daily-stats in success and error cases', async () => {
    backfillDailyStats.mockResolvedValueOnce(7);
    await import('../scripts/backfill-daily-stats.js');
    await flush();
    expect(logSpy).toHaveBeenCalledWith('Successfully backfilled DailyStat for 7 dates.');
    expect(mockPrisma.$disconnect).toHaveBeenCalledTimes(1);

    vi.resetModules();
    backfillDailyStats.mockRejectedValueOnce(new Error('failed'));
    await import('../scripts/backfill-daily-stats.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('runs cleanup-retention in success and error cases', async () => {
    purgeExpiredOperationalData.mockResolvedValueOnce({ failedEvents: 1, webhookDeliveries: 2 });
    pruneContractEvents.mockResolvedValueOnce(3);
    await import('../scripts/cleanup-retention.js');
    await flush();
    expect(logSpy).toHaveBeenCalledWith(
      JSON.stringify({ failedEvents: 1, webhookDeliveries: 2, events: 3 }),
    );

    vi.resetModules();
    purgeExpiredOperationalData.mockRejectedValueOnce(new Error('cleanup failed'));
    await import('../scripts/cleanup-retention.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('runs retry-failed for zero remaining, non-zero remaining, and invalid args', async () => {
    retryFailed.mockImplementationOnce(async (apply: (e: unknown) => Promise<void>) => {
      await apply({ id: 'e1' });
      return { retried: 1, recovered: 1, remaining: 0 };
    });
    await import('../scripts/retry-failed.js');
    await flush();
    expect(indexerApplyEvent).toHaveBeenCalledWith({ id: 'e1' });
    expect(exitSpy).toHaveBeenCalledWith(0);

    vi.resetModules();
    process.argv = ['node', 'retry-failed.js', '--id', 'evt-2'];
    retryFailed.mockResolvedValueOnce({ retried: 1, recovered: 0, remaining: 1 });
    await import('../scripts/retry-failed.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(2);

    vi.resetModules();
    process.argv = ['node', 'retry-failed.js', '--bad'];
    await import('../scripts/retry-failed.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('runs verify-integrity for clean, orphaned, and failing runs', async () => {
    verifyReferentialIntegrity.mockResolvedValueOnce({ totalOrphans: 0 });
    await import('../scripts/verify-integrity.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(0);

    vi.resetModules();
    verifyReferentialIntegrity.mockResolvedValueOnce({ totalOrphans: 2 });
    await import('../scripts/verify-integrity.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(2);

    vi.resetModules();
    verifyReferentialIntegrity.mockRejectedValueOnce(new Error('query error'));
    await import('../scripts/verify-integrity.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('runs snapshot-export and snapshot-import in success and error cases', async () => {
    process.argv = ['node', 'snapshot-export.js', '--out', 'snap.json.gz'];
    writeSnapshot.mockResolvedValueOnce({
      cursor: { lastLedger: 99 },
      tables: { providers: [{}], vouchers: [{}, {}] },
    });
    await import('../scripts/snapshot-export.js');
    await flush();
    expect(logSpy).toHaveBeenCalledWith('Exported 3 rows through ledger 99 to snap.json.gz');

    vi.resetModules();
    process.argv = ['node', 'snapshot-export.js'];
    writeSnapshot.mockResolvedValueOnce({ cursor: null, tables: {} });
    await import('../scripts/snapshot-export.js');
    await flush();
    expect(logSpy).toHaveBeenCalledWith(
      'Exported 0 rows through ledger unknown to sci-healthcare-snapshot.json.gz',
    );

    vi.resetModules();
    process.exitCode = undefined;
    writeSnapshot.mockRejectedValueOnce(new Error('disk full'));
    await import('../scripts/snapshot-export.js');
    await flush();
    expect(process.exitCode).toBe(1);

    vi.resetModules();
    process.exitCode = undefined;
    process.argv = ['node', 'snapshot-import.js', '--file', 'snap.json.gz'];
    readSnapshot.mockResolvedValueOnce({ tables: {} });
    importSnapshot.mockResolvedValueOnce(undefined);
    await import('../scripts/snapshot-import.js');
    await flush();
    expect(logSpy).toHaveBeenCalledWith('Imported snapshot from snap.json.gz');

    vi.resetModules();
    process.exitCode = undefined;
    process.argv = ['node', 'snapshot-import.js'];
    readSnapshot.mockRejectedValueOnce(new Error('not found'));
    await import('../scripts/snapshot-import.js');
    await flush();
    expect(process.exitCode).toBe(1);
  });

  it('runs wait-for-database in success and failure cases', async () => {
    await import('../scripts/wait-for-database.js');
    await flush();
    expect(waitForDatabase).toHaveBeenCalledTimes(1);
    expect(disconnect).toHaveBeenCalledTimes(1);

    vi.resetModules();
    waitForDatabase.mockRejectedValueOnce(new Error('unreachable'));
    await import('../scripts/wait-for-database.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('runs reconcile script across flags, mismatches, and invalid sample', async () => {
    process.argv = ['node', 'reconcile.js', '--sample', '10'];
    reconcile.mockResolvedValueOnce({ checked: 2, matched: 2, mismatched: 0, fixed: 0, errors: 0 });
    reconcileRegistry.mockResolvedValueOnce({
      checked: 1,
      matched: 1,
      mismatched: 0,
      fixed: 0,
      errors: 0,
    });
    mockPrisma.reconcileMismatch.count.mockResolvedValueOnce(0);
    await import('../scripts/reconcile.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(0);

    vi.resetModules();
    process.argv = ['node', 'reconcile.js', '--providers', '--fix'];
    reconcileRegistry.mockResolvedValueOnce({
      checked: 1,
      matched: 0,
      mismatched: 1,
      fixed: 0,
      errors: 1,
    });
    mockPrisma.reconcileMismatch.count.mockResolvedValueOnce(1);
    await import('../scripts/reconcile.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(2);

    vi.resetModules();
    process.argv = ['node', 'reconcile.js', '--vouchers'];
    reconcile.mockRejectedValueOnce(new Error('rpc error'));
    await import('../scripts/reconcile.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(1);

    vi.resetModules();
    process.argv = ['node', 'reconcile.js', '--sample=-1'];
    reconcile.mockResolvedValueOnce({ checked: 0 });
    reconcileRegistry.mockResolvedValueOnce({ checked: 0, errors: 0 });
    mockPrisma.reconcileMismatch.count.mockResolvedValueOnce(0);
    await import('../scripts/reconcile.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('runs backfill script across success, skipped event, and validation failures', async () => {
    process.argv = ['node', 'backfill.js', '--from', '100', '--to', '105'];
    getHealth.mockResolvedValueOnce({ oldestLedger: 50, latestLedger: 200 });
    collectEvents.mockResolvedValueOnce({
      events: [
        { id: 'e1', ledger: 100 },
        { id: 'e2', ledger: 101 },
        { id: 'e3', ledger: 102 },
        { id: 'e4', ledger: 106 },
      ],
      throughLedger: 105,
      hasMore: false,
    });
    decodeEvent
      .mockReturnValueOnce({ id: 'e1', name: 'voucher_created', ledger: 100 })
      .mockReturnValueOnce(null)
      .mockReturnValueOnce({ id: 'e3', name: 'voucher_claimed', ledger: 102 });
    indexerApplyEvent.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('bad row'));
    mockPrisma.indexerState.findUnique.mockResolvedValueOnce({ id: 1, lastLedger: 90 });
    mockPrisma.indexerState.upsert.mockResolvedValueOnce({ id: 1, lastLedger: 105 });

    await import('../scripts/backfill.js');
    await flush();
    expect(indexerApplyEvent).toHaveBeenCalledTimes(2);
    expect(recordFailure).toHaveBeenCalledTimes(1);
    expect(mockPrisma.indexerState.upsert).toHaveBeenCalled();

    vi.resetModules();
    process.argv = ['node', 'backfill.js', '--from', '10', '--to', '20'];
    getHealth.mockResolvedValueOnce({ oldestLedger: 50, latestLedger: 200 });
    await import('../scripts/backfill.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(1);

    vi.resetModules();
    process.argv = ['node', 'backfill.js', '--from', '200', '--to', '100'];
    getHealth.mockResolvedValueOnce({ oldestLedger: 50, latestLedger: 300 });
    await import('../scripts/backfill.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(1);

    vi.resetModules();
    process.argv = ['node', 'backfill.js'];
    getHealth.mockRejectedValueOnce(new Error('stop'));
    await import('../scripts/backfill.js');
    await flush();
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('records RPC fixture pages and parses record-rpc-fixtures args', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'rpc-fixtures-'));
    try {
      const { parseRecordArgs, recordRpcPages } = await import('../scripts/record-rpc-fixtures.js');
      const parsed = parseRecordArgs([
        '--from',
        '500',
        '--page-size',
        '2',
        '--max-pages',
        '3',
        '--out',
        dir,
      ]);
      expect(parsed).toEqual({
        startLedger: 500,
        pageSize: 2,
        maxPages: 3,
        outDir: path.resolve(dir),
      });

      const getEvents = vi
        .fn()
        .mockResolvedValueOnce({
          events: [{ id: '1' }, { id: '2' }],
          latestLedger: 505,
          cursor: 'c1',
        })
        .mockResolvedValueOnce({
          events: [{ id: '3' }],
          latestLedger: 506,
          cursor: 'c2',
        });

      const pages = await recordRpcPages({ getEvents, getLatestLedger: vi.fn() } as never, {
        ...parsed,
        contracts: ['CAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAHK3M'],
      });
      expect(pages).toBe(2);
      expect(getEvents).toHaveBeenCalledTimes(2);
      const saved = JSON.parse(readFileSync(path.join(dir, 'page-1.json'), 'utf8')) as {
        response: { events: unknown[] };
      };
      expect(saved.response.events).toHaveLength(2);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('starts src/index.ts and handles graceful and failing shutdown', async () => {
    const sigtermHandlers: (() => void)[] = [];
    const onceSpy = vi.spyOn(process, 'once').mockImplementation(((
      event: string,
      handler: () => void,
    ) => {
      if (event === 'SIGTERM') sigtermHandlers.push(handler);
      return process;
    }) as never);

    try {
      const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
      buildApp.mockResolvedValueOnce({ log, listen: appListen, close: appClose });
      indexerStart.mockResolvedValueOnce(undefined);
      indexerStop.mockResolvedValueOnce(undefined);
      webhookStop.mockResolvedValueOnce(undefined);
      appListen.mockResolvedValueOnce(undefined);
      appClose.mockResolvedValueOnce(undefined);

      await import('../index.js');
      await flush();
      expect(startTracingIfConfigured).toHaveBeenCalledTimes(1);
      expect(webhookStart).toHaveBeenCalledTimes(1);
      expect(appListen).toHaveBeenCalledTimes(1);

      sigtermHandlers[0]?.();
      sigtermHandlers[0]?.();
      await flush();
      expect(webhookStop).toHaveBeenCalledTimes(1);
      expect(indexerStop).toHaveBeenCalledTimes(1);
      expect(appClose).toHaveBeenCalledTimes(1);
      expect(exitSpy).toHaveBeenCalledWith(0);

      vi.resetModules();
      sigtermHandlers.length = 0;
      buildApp.mockResolvedValueOnce({ log, listen: appListen, close: appClose });
      indexerStart.mockResolvedValueOnce(undefined);
      webhookStop.mockRejectedValueOnce(new Error('stop failed'));
      appListen.mockResolvedValueOnce(undefined);

      await import('../index.js');
      await flush();
      sigtermHandlers[0]?.();
      await flush();
      expect(exitSpy).toHaveBeenCalledWith(1);

      vi.resetModules();
      waitForDatabase.mockRejectedValueOnce(new Error('boot failed'));
      await import('../index.js');
      await flush();
      expect(exitSpy).toHaveBeenCalledWith(1);
    } finally {
      onceSpy.mockRestore();
    }
  });
});
