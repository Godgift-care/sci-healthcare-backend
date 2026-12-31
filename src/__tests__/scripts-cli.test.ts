import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  listFailed: vi.fn(async () => [] as unknown[]),
  showFailed: vi.fn(async (_id?: string): Promise<unknown> => null),
  retryFailed: vi.fn(async (_apply?: unknown, _id?: string) => ({
    attempted: 0,
    applied: 0,
    remaining: 0,
  })),
  writeSnapshot: vi.fn(async (): Promise<unknown> => ({
    version: 1,
    exportedAt: '2026-12-22T00:00:00.000Z',
    tables: { provider: [{ a: 1 }], service: [] },
    cursor: { lastLedger: 42 },
  })),
  readSnapshot: vi.fn(async () => ({ mocked: true })),
  importSnapshot: vi.fn(async () => undefined),
  backfillDailyStats: vi.fn(async () => 3),
  verifyIntegrity: vi.fn(async () => ({ totalOrphans: 0, tables: {} })),
  purgeOperational: vi.fn(async () => ({ vouchers: 1 })),
  pruneEvents: vi.fn(async () => 2),
  archiveEvents: vi.fn(async () => ({
    enabled: true,
    archived: 1,
    deleted: 2,
    batches: 1,
    cutoff: null,
  })),
  waitForDatabase: vi.fn(async () => undefined),
  recordIndexerPaused: vi.fn(),
  disconnect: vi.fn(async () => undefined),
  prisma: {
    indexerState: {
      findUnique: vi.fn(async (): Promise<{ lastLedger: number } | null> => ({
        lastLedger: 42,
      })),
      update: vi.fn(async () => undefined),
    },
    // pause/resume write both audit trails in one transaction (#436, #385).
    adminAuditLog: { upsert: vi.fn(async () => ({})) },
    auditLog: {
      create: vi.fn(async () => ({
        id: 1,
        action: 'x',
        actor: 'x',
        target: null,
        details: null,
        createdAt: new Date(),
      })),
    },
    $transaction: vi.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(state.prisma)),
    $disconnect: vi.fn(async () => undefined),
  },
}));

vi.mock('pino', () => ({
  default: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../db.js', () => ({
  disconnect: state.disconnect,
  prisma: state.prisma,
  waitForDatabase: state.waitForDatabase,
}));
vi.mock('../lib/metrics.js', () => ({ recordIndexerPaused: state.recordIndexerPaused }));
vi.mock('../stellar/failed.js', () => ({
  listFailed: state.listFailed,
  showFailed: state.showFailed,
  retryFailed: state.retryFailed,
}));
vi.mock('../stellar/indexer.js', () => ({
  Indexer: class {
    log: unknown;
    applyEvent = vi.fn();
    constructor(log: unknown) {
      this.log = log;
    }
  },
}));
vi.mock('../lib/snapshot.js', () => ({
  writeSnapshot: state.writeSnapshot,
  readSnapshot: state.readSnapshot,
  importSnapshot: state.importSnapshot,
}));
vi.mock('../lib/daily-stats.js', () => ({ backfillDailyStats: state.backfillDailyStats }));
vi.mock('../lib/referential-integrity.js', () => ({
  verifyReferentialIntegrity: state.verifyIntegrity,
}));
vi.mock('../lib/retention.js', () => ({
  purgeExpiredOperationalData: state.purgeOperational,
  pruneContractEvents: state.pruneEvents,
  archiveContractEvents: state.archiveEvents,
}));

const originalArgv = process.argv;
let logSpy: ReturnType<typeof vi.spyOn>;
let errorSpy: ReturnType<typeof vi.spyOn>;
let exitSpy: ReturnType<typeof vi.spyOn>;

beforeEach(() => {
  vi.resetModules();
  vi.clearAllMocks();
  process.exitCode = undefined;
  logSpy = vi.spyOn(console, 'log').mockImplementation(() => undefined);
  errorSpy = vi.spyOn(console, 'error').mockImplementation(() => undefined);
  exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
});

afterEach(() => {
  process.argv = originalArgv;
  process.exitCode = undefined;
  logSpy.mockRestore();
  errorSpy.mockRestore();
  exitSpy.mockRestore();
});

describe('CLI scripts', () => {
  it('failed-list prints rows and reports errors', async () => {
    state.listFailed.mockResolvedValueOnce([{ id: 'failed-1' }]);
    await import('../scripts/failed-list.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify([{ id: 'failed-1' }], null, 2));

    vi.resetModules();
    vi.mocked(state.disconnect).mockClear();
    state.listFailed.mockRejectedValueOnce(new Error('db down'));
    await import('../scripts/failed-list.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(errorSpy).toHaveBeenCalledWith(expect.any(Error));
    expect(process.exitCode).toBe(1);
  });

  it('failed-show handles usage, success, missing rows and errors', async () => {
    process.argv = ['node', 'failed-show'];
    await import('../scripts/failed-show.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(errorSpy).toHaveBeenCalledWith('usage: failed:show -- <event-id>');
    expect(process.exitCode).toBe(2);

    vi.resetModules();
    vi.mocked(state.disconnect).mockClear();
    process.exitCode = undefined;
    errorSpy.mockClear();
    logSpy.mockClear();
    process.argv = ['node', 'failed-show', 'failed-1'];
    state.showFailed.mockResolvedValueOnce({ id: 'failed-1' });
    await import('../scripts/failed-show.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(logSpy).toHaveBeenCalledWith(JSON.stringify({ id: 'failed-1' }, null, 2));

    vi.resetModules();
    vi.mocked(state.disconnect).mockClear();
    logSpy.mockClear();
    process.argv = ['node', 'failed-show', 'missing'];
    state.showFailed.mockResolvedValueOnce(null);
    await import('../scripts/failed-show.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(errorSpy).toHaveBeenCalledWith('failed event not found');
    expect(process.exitCode).toBe(1);
    process.exitCode = undefined;
    errorSpy.mockClear();

    vi.resetModules();
    vi.mocked(state.disconnect).mockClear();
    process.argv = ['node', 'failed-show', 'boom'];
    state.showFailed.mockRejectedValueOnce(new Error('lookup failed'));
    await import('../scripts/failed-show.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(errorSpy).toHaveBeenCalledWith(expect.any(Error));
    expect(process.exitCode).toBe(1);
  });

  it('indexer-pause and indexer-resume update state and handle missing state', async () => {
    await import('../scripts/indexer-pause.js');
    await vi.waitFor(() =>
      expect(state.prisma.indexerState.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { paused: true },
      }),
    );
    expect(state.recordIndexerPaused).toHaveBeenCalledWith(true);
    expect(logSpy).toHaveBeenCalledWith('Indexer paused at ledger 42');

    vi.resetModules();
    vi.mocked(state.disconnect).mockClear();
    logSpy.mockClear();
    await import('../scripts/indexer-resume.js');
    await vi.waitFor(() =>
      expect(state.prisma.indexerState.update).toHaveBeenCalledWith({
        where: { id: 1 },
        data: { paused: false },
      }),
    );
    expect(state.recordIndexerPaused).toHaveBeenCalledWith(false);
    expect(logSpy).toHaveBeenCalledWith('Indexer resumed at ledger 42');

    vi.resetModules();
    vi.mocked(state.disconnect).mockClear();
    errorSpy.mockClear();
    state.prisma.indexerState.findUnique.mockResolvedValue(null);
    await import('../scripts/indexer-pause.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(errorSpy).toHaveBeenCalledWith(
      expect.objectContaining({ message: expect.stringContaining('pausing') }),
    );
    expect(process.exitCode).toBe(1);
  });

  it('retry-failed validates args and exits with the remaining count', async () => {
    process.argv = ['node', 'retry-failed', '--bad'];
    await import('../scripts/retry-failed.js');
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(1));
    expect(errorSpy).toHaveBeenCalledWith(expect.any(Error));

    vi.resetModules();
    vi.clearAllMocks();
    process.argv = ['node', 'retry-failed'];
    state.retryFailed.mockResolvedValueOnce({ attempted: 1, applied: 1, remaining: 0 });
    await import('../scripts/retry-failed.js');
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));
    expect(state.retryFailed).toHaveBeenCalledWith(expect.any(Function), undefined);

    vi.resetModules();
    vi.clearAllMocks();
    process.argv = ['node', 'retry-failed', '--id', 'failed-9'];
    state.retryFailed.mockResolvedValueOnce({ attempted: 1, applied: 0, remaining: 2 });
    await import('../scripts/retry-failed.js');
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(2));
    expect(state.retryFailed).toHaveBeenCalledWith(expect.any(Function), 'failed-9');
  });

  it('snapshot-export reports row counts and handles numbers, strings and missing ledgers', async () => {
    process.argv = ['node', 'snapshot-export', '--out', '/tmp/out.gz'];
    await import('../scripts/snapshot-export.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(logSpy).toHaveBeenCalledWith('Exported 1 rows through ledger 42 to /tmp/out.gz');

    for (const [cursor, ledger] of [
      [{ lastLedger: '42' }, '42'],
      [{ lastLedger: null }, 'unknown'],
      [undefined, 'unknown'],
    ] as const) {
      vi.resetModules();
      vi.clearAllMocks();
      state.writeSnapshot.mockResolvedValueOnce({
        version: 1,
        exportedAt: '2026-12-22T00:00:00.000Z',
        tables: { provider: [] },
        cursor,
      });
      await import('../scripts/snapshot-export.js');
      await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
      expect(logSpy).toHaveBeenCalledWith(
        `Exported 0 rows through ledger ${ledger} to /tmp/out.gz`,
      );
    }

    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = undefined;
    state.writeSnapshot.mockRejectedValueOnce(new Error('export failed'));
    await import('../scripts/snapshot-export.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(errorSpy).toHaveBeenCalledWith(expect.any(Error));
    expect(process.exitCode).toBe(1);
  });

  it('snapshot-import imports valid snapshots and reports failures', async () => {
    process.argv = ['node', 'snapshot-import', '--file', '/tmp/in.gz'];
    await import('../scripts/snapshot-import.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(state.importSnapshot).toHaveBeenCalledWith({ mocked: true });
    expect(logSpy).toHaveBeenCalledWith('Imported snapshot from /tmp/in.gz');

    vi.resetModules();
    vi.clearAllMocks();
    process.exitCode = undefined;
    state.readSnapshot.mockRejectedValueOnce(new Error('bad snapshot'));
    await import('../scripts/snapshot-import.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(errorSpy).toHaveBeenCalledWith(expect.any(Error));
    expect(process.exitCode).toBe(1);
  });

  it('backfill-daily-stats, cleanup-retention and wait-for-database run cleanly', async () => {
    await import('../scripts/backfill-daily-stats.js');
    await vi.waitFor(() => expect(state.prisma.$disconnect).toHaveBeenCalled());
    expect(logSpy).toHaveBeenCalledWith('Successfully backfilled DailyStat for 3 dates.');

    vi.resetModules();
    vi.clearAllMocks();
    await import('../scripts/cleanup-retention.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());
    expect(logSpy).toHaveBeenCalledWith(
      JSON.stringify({
        vouchers: 1,
        events: { enabled: true, archived: 1, deleted: 2, batches: 1, cutoff: null },
      }),
    );

    vi.resetModules();
    vi.clearAllMocks();
    await import('../scripts/wait-for-database.js');
    await vi.waitFor(() => expect(state.disconnect).toHaveBeenCalled());

    vi.resetModules();
    vi.clearAllMocks();
    state.waitForDatabase.mockRejectedValueOnce(new Error('unavailable'));
    await import('../scripts/wait-for-database.js');
    await vi.waitFor(() =>
      expect(errorSpy).toHaveBeenCalledWith('Database availability check failed: unavailable'),
    );
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('verify-integrity exits 0 or 2 depending on orphans', async () => {
    await import('../scripts/verify-integrity.js');
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(0));

    vi.resetModules();
    vi.clearAllMocks();
    state.verifyIntegrity.mockResolvedValueOnce({ totalOrphans: 1, tables: { voucher: 1 } });
    await import('../scripts/verify-integrity.js');
    await vi.waitFor(() => expect(exitSpy).toHaveBeenCalledWith(2));

    vi.resetModules();
    vi.clearAllMocks();
    state.verifyIntegrity.mockRejectedValueOnce(new Error('check failed'));
    await import('../scripts/verify-integrity.js');
    await vi.waitFor(() => expect(errorSpy).toHaveBeenCalledWith(expect.any(Error)));
    expect(exitSpy).toHaveBeenCalledWith(1);
  });
});
