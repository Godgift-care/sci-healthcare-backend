import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Runtime coverage for the operator scripts. Each command runs its `main()`
 * as soon as it is imported, so these tests mock the database, RPC and
 * libraries and then load the script with a controlled `process.argv`.
 */

const mocks = vi.hoisted(() => {
  const fn = () => vi.fn();
  return {
    log: { info: fn(), warn: fn(), error: fn(), debug: fn() },
    prisma: {
      $disconnect: fn(),
      indexerState: { findUnique: fn(), update: fn(), upsert: fn() },
      reconcileMismatch: { count: fn() },
      // pause/resume write both audit trails in one transaction (#436, #385).
      adminAuditLog: { upsert: fn() },
      auditLog: { create: fn() },
      $transaction: fn(),
    },
    disconnect: fn(),
    waitForDatabase: fn(),
    server: { getHealth: fn(), getEvents: fn() },
    indexerInstance: { applyEvent: fn() },
    collectEvents: fn(),
    decodeEvent: fn(),
    recordFailure: fn(),
    showFailed: fn(),
    listFailed: fn(),
    retryFailed: fn(),
    createServer: fn(),
    reconcile: fn(),
    reconcileRegistry: fn(),
    backfillDailyStats: fn(),
    purgeExpiredOperationalData: fn(),
    archiveContractEvents: fn(),
    writeSnapshot: fn(),
    readSnapshot: fn(),
    importSnapshot: fn(),
    verifyReferentialIntegrity: fn(),
    recordIndexerPaused: fn(),
  };
});

vi.mock('pino', () => ({ default: () => mocks.log }));
vi.mock('../db.js', () => ({
  prisma: mocks.prisma,
  disconnect: mocks.disconnect,
  waitForDatabase: mocks.waitForDatabase,
}));
vi.mock('../env.js', () => ({
  env: {
    LOG_LEVEL: 'error',
    INDEXER_ARCHIVE_RPC_URL: undefined,
    NETWORK_PASSPHRASE: 'Test SDF Network ; September 2015',
  },
  INDEXED_CONTRACTS: ['C1'],
}));
vi.mock('../stellar/client.js', () => ({ server: mocks.server }));
vi.mock('../stellar/indexer.js', () => ({
  Indexer: class {
    applyEvent = mocks.indexerInstance.applyEvent;
    // Mirrors Indexer.applyEvents (#412): one savepoint per event, failures
    // recorded to FailedEvent and skipped rather than aborting the page.
    async applyEvents(items: Array<{ raw: unknown; decoded: unknown }>): Promise<number> {
      let applied = 0;
      for (const { raw, decoded } of items) {
        try {
          await mocks.indexerInstance.applyEvent(decoded);
          applied += 1;
        } catch (err) {
          await mocks.recordFailure(mocks.prisma, raw, decoded, err);
        }
      }
      return applied;
    }
  },
}));
vi.mock('../stellar/paging.js', () => ({ collectEvents: mocks.collectEvents }));
vi.mock('../stellar/events.js', () => ({ decodeEvent: mocks.decodeEvent }));
vi.mock('../stellar/failed.js', () => ({
  recordFailure: mocks.recordFailure,
  showFailed: mocks.showFailed,
  listFailed: mocks.listFailed,
  retryFailed: mocks.retryFailed,
}));
vi.mock('../stellar/rpc-pool.js', () => ({ createServer: mocks.createServer }));
vi.mock('../stellar/reconcile.js', () => ({
  reconcile: mocks.reconcile,
  readVoucherFromChain: vi.fn(),
  readVoucherOptionsFromChain: vi.fn(),
}));
vi.mock('../stellar/reconcile-registry.js', () => ({
  reconcileRegistry: mocks.reconcileRegistry,
}));
vi.mock('../lib/daily-stats.js', () => ({ backfillDailyStats: mocks.backfillDailyStats }));
vi.mock('../lib/retention.js', () => ({
  purgeExpiredOperationalData: mocks.purgeExpiredOperationalData,
  archiveContractEvents: mocks.archiveContractEvents,
}));
vi.mock('../lib/snapshot.js', () => ({
  writeSnapshot: mocks.writeSnapshot,
  readSnapshot: mocks.readSnapshot,
  importSnapshot: mocks.importSnapshot,
}));
vi.mock('../lib/referential-integrity.js', () => ({
  verifyReferentialIntegrity: mocks.verifyReferentialIntegrity,
}));
vi.mock('../lib/metrics.js', () => ({ recordIndexerPaused: mocks.recordIndexerPaused }));

const LOADERS = {
  'backfill-daily-stats': () => import('../scripts/backfill-daily-stats.js'),
  backfill: () => import('../scripts/backfill.js'),
  'cleanup-retention': () => import('../scripts/cleanup-retention.js'),
  'failed-list': () => import('../scripts/failed-list.js'),
  'failed-show': () => import('../scripts/failed-show.js'),
  'indexer-pause': () => import('../scripts/indexer-pause.js'),
  'indexer-resume': () => import('../scripts/indexer-resume.js'),
  reconcile: () => import('../scripts/reconcile.js'),
  'record-rpc-fixtures': () => import('../scripts/record-rpc-fixtures.js'),
  'retry-failed': () => import('../scripts/retry-failed.js'),
  'snapshot-export': () => import('../scripts/snapshot-export.js'),
  'snapshot-import': () => import('../scripts/snapshot-import.js'),
  'verify-integrity': () => import('../scripts/verify-integrity.js'),
  'wait-for-database': () => import('../scripts/wait-for-database.js'),
} as const;

type ScriptName = keyof typeof LOADERS;

const originalArgv = process.argv;
const originalExitCode = process.exitCode;
let exitSpy: ReturnType<typeof vi.spyOn>;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;

async function flush(): Promise<void> {
  for (let i = 0; i < 4; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

async function run(name: ScriptName, args: string[] = []): Promise<void> {
  vi.resetModules();
  process.argv = ['node', path.resolve(`src/scripts/${name}.ts`), ...args];
  await LOADERS[name]();
  await flush();
}

beforeEach(() => {
  vi.clearAllMocks();
  process.exitCode = undefined;

  mocks.waitForDatabase.mockResolvedValue(undefined);
  mocks.disconnect.mockResolvedValue(undefined);
  mocks.prisma.$disconnect.mockResolvedValue(undefined);
  mocks.prisma.indexerState.findUnique.mockResolvedValue(null);
  mocks.prisma.indexerState.update.mockResolvedValue({});
  mocks.prisma.indexerState.upsert.mockResolvedValue({});
  mocks.prisma.adminAuditLog.upsert.mockResolvedValue({});
  mocks.prisma.auditLog.create.mockResolvedValue({
    id: 1,
    action: 'indexer.pause',
    actor: 'test',
    target: 'indexer',
    details: null,
    createdAt: new Date(),
  });
  mocks.prisma.$transaction.mockImplementation(async (fn: (tx: unknown) => Promise<unknown>) =>
    fn(mocks.prisma),
  );
  mocks.prisma.reconcileMismatch.count.mockResolvedValue(0);
  mocks.server.getHealth.mockResolvedValue({ latestLedger: 200, oldestLedger: 100 });
  mocks.server.getEvents.mockResolvedValue({ events: [], latestLedger: 200, cursor: 'c' });
  mocks.indexerInstance.applyEvent.mockResolvedValue(undefined);
  mocks.collectEvents.mockResolvedValue({ events: [], throughLedger: 150, hasMore: false });
  mocks.decodeEvent.mockReturnValue(null);
  mocks.recordFailure.mockResolvedValue(undefined);
  mocks.showFailed.mockResolvedValue(null);
  mocks.listFailed.mockResolvedValue([]);
  mocks.retryFailed.mockResolvedValue({ retried: 0, failed: 0, remaining: 0 });
  mocks.createServer.mockReturnValue({ getHealth: vi.fn(), getEvents: vi.fn() });
  mocks.reconcile.mockResolvedValue({ checked: 0, mismatches: 0, fixed: 0 });
  mocks.reconcileRegistry.mockResolvedValue({ checked: 0, mismatches: 0, errors: 0 });
  mocks.backfillDailyStats.mockResolvedValue(3);
  mocks.purgeExpiredOperationalData.mockResolvedValue({ failedEvents: 0 });
  mocks.archiveContractEvents.mockResolvedValue({ archived: 0, deleted: 0 });
  mocks.writeSnapshot.mockResolvedValue({
    tables: { voucher: [{}, {}] },
    cursor: { lastLedger: 12 },
  });
  mocks.readSnapshot.mockResolvedValue({ tables: {} });
  mocks.importSnapshot.mockResolvedValue(undefined);
  mocks.verifyReferentialIntegrity.mockResolvedValue({ totalOrphans: 0 });
  mocks.recordIndexerPaused.mockReturnValue(undefined);

  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
});

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = originalExitCode;
  vi.restoreAllMocks();
});

describe('backfill command', () => {
  const event = (ledger: number, name = 'voucher_created') => ({ ledger, name });

  it('requires --from and validates --to', async () => {
    await run('backfill', []);
    expect(errorSpy).toHaveBeenCalledWith('--from <ledger> is required (non-negative integer)');
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockClear();
    await run('backfill', ['--from', '100', '--to', '50']);
    expect(errorSpy).toHaveBeenCalledWith('--to must be an integer >= --from (100)');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('refuses a range older than RPC retention without an archive endpoint', async () => {
    mocks.server.getHealth.mockResolvedValue({ latestLedger: 200, oldestLedger: 120 });
    await run('backfill', ['--from', '100']);
    expect(errorSpy).toHaveBeenCalledWith(expect.stringContaining('older than the RPC'));
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('applies decoded events, records failures and updates the cursor', async () => {
    const events = [
      { ledger: 101 },
      { ledger: 102 },
      { ledger: 103 },
      { ledger: 151 },
      { ledger: 104 },
    ];
    mocks.collectEvents.mockResolvedValue({ events, throughLedger: 200, hasMore: true });
    mocks.decodeEvent
      .mockReturnValueOnce(null)
      .mockReturnValueOnce(event(102))
      .mockReturnValueOnce(event(103))
      .mockReturnValueOnce(event(104));
    mocks.indexerInstance.applyEvent
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('bad projection'))
      .mockResolvedValueOnce(undefined);
    mocks.prisma.indexerState.findUnique.mockResolvedValue({ lastLedger: 50 });
    process.env.SPONSOR_CONTRACT_ID = 'CSPONSOR';

    try {
      await run('backfill', ['--from', '100']);
    } finally {
      delete process.env.SPONSOR_CONTRACT_ID;
    }

    expect(mocks.recordFailure).toHaveBeenCalledTimes(1);
    expect(mocks.collectEvents).toHaveBeenCalledWith(
      mocks.server,
      expect.objectContaining({ startLedger: 100, contractIds: ['C1', 'CSPONSOR'] }),
    );
    expect(mocks.prisma.indexerState.upsert).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: 1 },
        update: expect.objectContaining({ lastLedger: 200, gap: false }),
      }),
    );
    expect(mocks.disconnect).toHaveBeenCalled();
  });

  it('uses the archive endpoint for ledgers older than the live RPC', async () => {
    mocks.server.getHealth.mockResolvedValue({ latestLedger: 200, oldestLedger: 120 });
    const archive = { getHealth: vi.fn(), getEvents: vi.fn() };
    mocks.collectEvents.mockImplementation(
      async (source: unknown): Promise<Record<string, unknown>> =>
        source === archive
          ? { events: [], throughLedger: 119, hasMore: true }
          : { events: [], throughLedger: 130, hasMore: false },
    );
    mocks.createServer.mockReturnValue(archive);
    const advice = await import('../env.js');
    (advice.env as { INDEXER_ARCHIVE_RPC_URL?: string }).INDEXER_ARCHIVE_RPC_URL =
      'https://archive.example/rpc';
    try {
      await run('backfill', ['--from', '100', '--to', '130']);
    } finally {
      delete (advice.env as { INDEXER_ARCHIVE_RPC_URL?: string }).INDEXER_ARCHIVE_RPC_URL;
    }
    expect(mocks.createServer).toHaveBeenCalledWith('https://archive.example/rpc');
    expect(mocks.collectEvents).toHaveBeenCalledWith(
      archive,
      expect.objectContaining({ startLedger: 100 }),
    );
  });
});

describe('reconcile command', () => {
  it('runs both checks by default and exits zero when clean', async () => {
    await run('reconcile', []);
    expect(mocks.reconcile).toHaveBeenCalledWith(expect.objectContaining({ fix: false }));
    expect(mocks.reconcileRegistry).toHaveBeenCalledWith({ fix: false });
    expect(exitSpy).toHaveBeenCalledWith(0);
  });

  it('supports --providers, --vouchers, --fix and --repair, and exits 2 on drift', async () => {
    mocks.prisma.reconcileMismatch.count.mockResolvedValue(2);
    await run('reconcile', ['--providers', '--repair']);
    expect(mocks.reconcile).not.toHaveBeenCalled();
    expect(mocks.reconcileRegistry).toHaveBeenCalledWith({ fix: true });
    expect(exitSpy).toHaveBeenCalledWith(2);

    exitSpy.mockClear();
    mocks.reconcile.mockClear();
    mocks.reconcileRegistry.mockClear();
    mocks.prisma.reconcileMismatch.count.mockResolvedValue(0);
    mocks.reconcileRegistry.mockResolvedValue({ checked: 1, mismatches: 0, errors: 1 });
    await run('reconcile', ['--vouchers', '--fix', '--sample', '0']);
    expect(mocks.reconcile).toHaveBeenCalledWith(expect.objectContaining({ fix: true, sample: 0 }));
    expect(mocks.reconcileRegistry).not.toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);
  });
});

describe('record-rpc-fixtures helpers', () => {
  it('parses every option and defaults the rest', async () => {
    const { parseRecordArgs, recordRpcPages } = await import('../scripts/record-rpc-fixtures.js');
    expect(parseRecordArgs([])).toMatchObject({ startLedger: 1, pageSize: 100, maxPages: 5 });
    const dir = mkdtempSync(path.join(tmpdir(), 'record-'));
    try {
      expect(
        parseRecordArgs(['--from', '9', '--page-size', '2', '--max-pages', '1', '--out', dir]),
      ).toMatchObject({ startLedger: 9, pageSize: 2, maxPages: 1, outDir: dir });

      const source = {
        getEvents: vi
          .fn()
          .mockResolvedValueOnce({
            events: [{ id: 'a' }, { id: 'b' }],
            latestLedger: 5,
            cursor: 'c1',
          })
          .mockResolvedValueOnce({ events: [{ id: 'c' }], latestLedger: 5, cursor: 'c2' }),
        getLatestLedger: vi.fn(),
      };
      const pages = await recordRpcPages(source, {
        startLedger: 9,
        pageSize: 2,
        maxPages: 5,
        outDir: dir,
      });
      expect(pages).toBe(2);
      expect(readdirSync(dir).sort()).toEqual(['page-1.json', 'page-2.json']);
      expect(source.getEvents).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ cursor: 'c1' }),
      );

      const stopped = await recordRpcPages(
        {
          getEvents: vi.fn().mockResolvedValue({ events: [], latestLedger: 5 }),
          getLatestLedger: vi.fn(),
        },
        { startLedger: 1, pageSize: 2, maxPages: 5, outDir: dir, contracts: ['C1'] },
      );
      expect(stopped).toBe(1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('small operator scripts', () => {
  it('backfills daily stats and reports failures', async () => {
    await run('backfill-daily-stats');
    expect(logSpy).toHaveBeenCalledWith('Successfully backfilled DailyStat for 3 dates.');
    expect(mocks.prisma.$disconnect).toHaveBeenCalled();

    mocks.backfillDailyStats.mockRejectedValueOnce(new Error('boom'));
    await run('backfill-daily-stats');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('runs retention cleanup and reports failures', async () => {
    await run('cleanup-retention');
    expect(mocks.archiveContractEvents).toHaveBeenCalled();
    expect(mocks.disconnect).toHaveBeenCalled();

    mocks.purgeExpiredOperationalData.mockRejectedValueOnce(new Error('boom'));
    await run('cleanup-retention');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('lists failed events and reports failures', async () => {
    mocks.listFailed.mockResolvedValue([{ id: 'evt-1' }]);
    await run('failed-list');
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify([{ id: 'evt-1' }], null, 2));
    expect(mocks.disconnect).toHaveBeenCalled();

    mocks.listFailed.mockRejectedValueOnce(new Error('boom'));
    await run('failed-list');
    expect(process.exitCode).toBe(1);
  });

  it('shows one failed event, usage and not-found errors', async () => {
    await run('failed-show', []);
    expect(errorSpy).toHaveBeenCalledWith('usage: failed:show -- <event-id>');
    expect(process.exitCode).toBe(2);

    process.exitCode = undefined;
    await run('failed-show', ['missing']);
    expect(errorSpy).toHaveBeenCalledWith('failed event not found');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    mocks.showFailed.mockResolvedValue({ id: 'evt-1' });
    await run('failed-show', ['evt-1']);
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify({ id: 'evt-1' }, null, 2));

    mocks.showFailed.mockRejectedValueOnce(new Error('boom'));
    await run('failed-show', ['evt-1']);
    expect(process.exitCode).toBe(1);
  });

  it('pauses and resumes the indexer, and rejects a missing state row', async () => {
    await run('indexer-pause');
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('IndexerState') }),
    );
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    mocks.prisma.indexerState.findUnique.mockResolvedValue({ lastLedger: 42 });
    await run('indexer-pause');
    expect(mocks.recordIndexerPaused).toHaveBeenCalledWith(true);
    expect(logSpy).toHaveBeenCalledWith('Indexer paused at ledger 42');

    mocks.prisma.indexerState.findUnique.mockResolvedValue({ lastLedger: 42 });
    await run('indexer-resume');
    expect(mocks.recordIndexerPaused).toHaveBeenCalledWith(false);
    expect(logSpy).toHaveBeenCalledWith('Indexer resumed at ledger 42');

    process.exitCode = undefined;
    mocks.prisma.indexerState.findUnique.mockRejectedValueOnce(new Error('boom'));
    await run('indexer-resume');
    expect(process.exitCode).toBe(1);
  });

  it('exports and imports snapshots, including failures and missing cursor', async () => {
    await run('snapshot-export', ['--out', 'out.json.gz']);
    expect(logSpy).toHaveBeenCalledWith('Exported 2 rows through ledger 12 to out.json.gz');

    mocks.writeSnapshot.mockResolvedValueOnce({ tables: {}, cursor: null });
    await run('snapshot-export');
    expect(logSpy).toHaveBeenCalledWith(
      'Exported 0 rows through ledger unknown to sci-healthcare-snapshot.json.gz',
    );

    mocks.writeSnapshot.mockRejectedValueOnce(new Error('disk full'));
    await run('snapshot-export');
    expect(process.exitCode).toBe(1);

    process.exitCode = undefined;
    await run('snapshot-import', ['--file', 'in.json.gz']);
    expect(logSpy).toHaveBeenCalledWith('Imported snapshot from in.json.gz');
    expect(mocks.importSnapshot).toHaveBeenCalledWith({ tables: {} });

    mocks.readSnapshot.mockRejectedValueOnce(new Error('bad file'));
    await run('snapshot-import');
    expect(process.exitCode).toBe(1);
  });

  it('verifies referential integrity and exits by orphan count', async () => {
    await run('verify-integrity');
    expect(mocks.log.info).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(0);

    exitSpy.mockClear();
    mocks.verifyReferentialIntegrity.mockResolvedValueOnce({ totalOrphans: 2 });
    await run('verify-integrity');
    expect(mocks.log.error).toHaveBeenCalled();
    expect(exitSpy).toHaveBeenCalledWith(2);

    exitSpy.mockClear();
    mocks.verifyReferentialIntegrity.mockRejectedValueOnce(new Error('boom'));
    await run('verify-integrity');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('waits for the database and reports failure', async () => {
    await run('wait-for-database');
    expect(mocks.waitForDatabase).toHaveBeenCalled();
    expect(mocks.disconnect).toHaveBeenCalled();

    exitSpy.mockClear();
    mocks.waitForDatabase.mockRejectedValueOnce(new Error('down'));
    await run('wait-for-database');
    expect(errorSpy).toHaveBeenCalledWith('Database availability check failed');
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockClear();
    mocks.waitForDatabase.mockRejectedValueOnce(
      Object.assign(new Error('deadline'), { reason: "P1001: can't reach the database server" }),
    );
    await run('wait-for-database');
    expect(errorSpy).toHaveBeenCalledWith(
      "Database availability check failed: P1001: can't reach the database server",
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('retries failed events with optional id and exits by remaining count', async () => {
    await run('retry-failed', ['--id', 'evt-1']);
    expect(mocks.retryFailed).toHaveBeenCalledWith(expect.any(Function), 'evt-1');
    expect(exitSpy).toHaveBeenCalledWith(0);

    exitSpy.mockClear();
    mocks.retryFailed.mockResolvedValueOnce({ retried: 0, failed: 1, remaining: 1 });
    await run('retry-failed');
    expect(mocks.retryFailed).toHaveBeenCalledWith(expect.any(Function), undefined);
    expect(exitSpy).toHaveBeenCalledWith(2);

    exitSpy.mockClear();
    await run('retry-failed', ['--wat']);
    expect(exitSpy).toHaveBeenCalledWith(1);

    exitSpy.mockClear();
    mocks.retryFailed.mockRejectedValueOnce(new Error('boom'));
    await run('retry-failed');
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
