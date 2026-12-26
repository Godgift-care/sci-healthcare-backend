import { nativeToScVal } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { env, INDEXED_CONTRACTS } from '../env.js';
import { main, replayRange } from '../scripts/replay.js';
import { server } from '../stellar/client.js';
import type { Indexer } from '../stellar/indexer.js';

const mocks = vi.hoisted(() => ({
  waitForDatabase: vi.fn(async () => {}),
  disconnect: vi.fn(async () => {}),
  getHealth: vi.fn(),
  collectEvents: vi.fn(),
  recordFailure: vi.fn(async () => {}),
  createServer: vi.fn(),
}));

vi.mock('../db.js', () => ({
  prisma: {},
  waitForDatabase: mocks.waitForDatabase,
  disconnect: mocks.disconnect,
}));

vi.mock('../stellar/client.js', () => ({
  server: { getHealth: mocks.getHealth },
}));

vi.mock('../stellar/paging.js', () => ({
  collectEvents: mocks.collectEvents,
}));

vi.mock('../stellar/failed.js', () => ({
  recordFailure: mocks.recordFailure,
}));

vi.mock('../stellar/rpc-pool.js', () => ({
  createServer: mocks.createServer,
}));

function fakeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger;
}

function rawEvent(name: string, ledger: number, valid = true) {
  return {
    id: `${name}-${ledger}`,
    contractId: env.REGISTRY_CONTRACT_ID,
    txHash: 'a'.repeat(64),
    ledger,
    ledgerClosedAt: '2026-10-01T00:00:00Z',
    topic: valid ? [nativeToScVal(name, { type: 'symbol' })] : [],
    value: nativeToScVal('', { type: 'string' }),
  };
}

function page(events: ReturnType<typeof rawEvent>[], throughLedger: number, hasMore = false) {
  return { events, throughLedger, hasMore };
}

const previousSponsor = process.env.SPONSOR_CONTRACT_ID;
const previousArchive = env.INDEXER_ARCHIVE_RPC_URL;
const originalArgv = process.argv;

beforeEach(() => {
  vi.clearAllMocks();
  env.INDEXER_ARCHIVE_RPC_URL = undefined;
  delete process.env.SPONSOR_CONTRACT_ID;
  mocks.getHealth.mockResolvedValue({ oldestLedger: 1, latestLedger: 200 });
});

afterEach(() => {
  env.INDEXER_ARCHIVE_RPC_URL = previousArchive;
  if (previousSponsor === undefined) delete process.env.SPONSOR_CONTRACT_ID;
  else process.env.SPONSOR_CONTRACT_ID = previousSponsor;
  process.argv = originalArgv;
  vi.restoreAllMocks();
});

describe('replayRange (#458)', () => {
  it('rejects an invalid ledger range before calling the RPC', async () => {
    await expect(replayRange({ from: -1 })).rejects.toThrow(/--from/);
    await expect(replayRange({ from: 1.5 })).rejects.toThrow(/--from/);
    await expect(replayRange({ from: 10, to: 5 })).rejects.toThrow(/--to/);
    await expect(replayRange({ from: 10, to: 10.5 })).rejects.toThrow(/--to/);
    expect(mocks.collectEvents).not.toHaveBeenCalled();
  });

  it('requires an archive RPC for ledgers older than the RPC retention window', async () => {
    mocks.getHealth.mockResolvedValue({ oldestLedger: 50, latestLedger: 200 });

    await expect(replayRange({ from: 10, to: 20 })).rejects.toThrow(/INDEXER_ARCHIVE_RPC_URL/);
  });

  it('uses the archive RPC for old ledgers and the primary RPC after it', async () => {
    const archive = { archive: true };
    mocks.createServer.mockReturnValue(archive);
    env.INDEXER_ARCHIVE_RPC_URL = 'https://archive.example.org';
    mocks.getHealth.mockResolvedValue({ oldestLedger: 50, latestLedger: 80 });

    mocks.collectEvents.mockImplementation(
      async (source: unknown, opts: { startLedger: number }) => {
        if (source === archive) {
          if (opts.startLedger === 10) {
            return page([], 30, true);
          }
          return page([rawEvent('provider_registered', 40)], 49);
        }
        return page([rawEvent('provider_registered', 60)], 80);
      },
    );

    const result = await replayRange({
      from: 10,
      to: 80,
      dryRun: true,
      log: fakeLog(),
      indexer: { applyEvent: vi.fn() } as unknown as Indexer,
    });

    expect(result).toMatchObject({ from: 10, to: 80, dryRun: true, processed: 2, applied: 0 });
    expect(mocks.collectEvents).toHaveBeenCalledTimes(3);
    expect(mocks.collectEvents.mock.calls[0]![0]).toBe(archive);
    expect(mocks.collectEvents.mock.calls[1]![0]).toBe(archive);
    expect(mocks.collectEvents.mock.calls[2]![0]).toBe(server);
  });

  it('skips undecodable events and events outside the requested range', async () => {
    mocks.collectEvents.mockResolvedValue(
      page(
        [
          rawEvent('provider_registered', 101),
          rawEvent('bad', 102, false),
          rawEvent('provider_registered', 103),
        ],
        103,
      ),
    );

    const result = await replayRange({
      from: 101,
      to: 102,
      dryRun: true,
      log: fakeLog(),
      indexer: { applyEvent: vi.fn() } as unknown as Indexer,
    });

    expect(result).toMatchObject({ processed: 2, skipped: 1, applied: 0, failed: 0 });
  });

  it('applies events, logs progress, and keeps the cursor untouched', async () => {
    const applyEvent = vi.fn(async () => {});
    const log = fakeLog();
    process.env.SPONSOR_CONTRACT_ID = `C${'X'.repeat(55)}`;
    mocks.collectEvents.mockResolvedValue(
      page(
        [
          rawEvent('provider_registered', 101),
          rawEvent('provider_registered', 101),
          rawEvent('bad', 101, false),
        ],
        101,
      ),
    );

    const result = await replayRange({
      from: 101,
      to: 101,
      log,
      indexer: { applyEvent } as unknown as Indexer,
    });

    expect(result).toMatchObject({ processed: 3, applied: 2, skipped: 1, failed: 0 });
    expect(applyEvent).toHaveBeenCalledTimes(2);
    expect(mocks.collectEvents).toHaveBeenCalledWith(
      server,
      expect.objectContaining({
        contractIds: [...INDEXED_CONTRACTS, process.env.SPONSOR_CONTRACT_ID],
      }),
    );
    expect(log.info).toHaveBeenCalledWith(
      expect.objectContaining({ applied: 2, processed: 3 }),
      'event replay progress',
    );
  });

  it('records failed events and continues the replay', async () => {
    const applyEvent = vi.fn(async () => {
      throw new Error('projection failed');
    });
    const log = fakeLog();
    mocks.collectEvents.mockResolvedValue(
      page([rawEvent('provider_registered', 101), rawEvent('provider_registered', 102)], 102),
    );

    const result = await replayRange({
      from: 101,
      log,
      indexer: { applyEvent } as unknown as Indexer,
    });

    expect(result).toMatchObject({ processed: 2, applied: 0, failed: 2, to: 200 });
    expect(mocks.recordFailure).toHaveBeenCalledTimes(2);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'provider_registered', ledger: 101 }),
      'replay: event skipped',
    );
  });

  it('creates its own logger and indexer when none are supplied', async () => {
    mocks.collectEvents.mockResolvedValue(page([], 150));

    const result = await replayRange({ from: 150, dryRun: true });

    expect(result).toMatchObject({ from: 150, to: 200, dryRun: true });
  });
});

describe('replay CLI main (#458)', () => {
  function exitSpy() {
    return vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
      throw new Error(`exit ${code}`);
    }) as never);
  }

  it('prints a usage error when --from is missing or invalid', async () => {
    const exit = exitSpy();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.argv = ['node', 'replay', '--from=-1'];

    await expect(main()).rejects.toThrow('exit 1');
    expect(error).toHaveBeenCalledWith('--from <ledger> is required (non-negative integer)');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('prints a usage error when --to is before --from', async () => {
    const exit = exitSpy();
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    process.argv = ['node', 'replay', '--from', '20', '--to', '10'];

    await expect(main()).rejects.toThrow('exit 1');
    expect(error).toHaveBeenCalledWith('--to must be an integer >= --from (20)');
    expect(exit).toHaveBeenCalledWith(1);
  });

  it('prints the JSON summary and sets exit code 0 on success', async () => {
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    process.argv = ['node', 'replay', '--from', '101', '--to', '101', '--dry-run'];
    mocks.collectEvents.mockResolvedValue(page([rawEvent('provider_registered', 101)], 101));

    await main();

    expect(log).toHaveBeenCalledWith(
      JSON.stringify({
        from: 101,
        to: 101,
        dryRun: true,
        processed: 1,
        applied: 0,
        skipped: 0,
        failed: 0,
      }),
    );
    expect(mocks.disconnect).toHaveBeenCalled();
  });

  it('sets exit code 2 when replay records failures', async () => {
    vi.spyOn(console, 'log').mockImplementation(() => {});
    process.exitCode = undefined;
    process.argv = ['node', 'replay', '--from', '101', '--to', '101'];
    mocks.collectEvents.mockResolvedValue(page([rawEvent('provider_registered', 101)], 101));

    await main();

    expect(process.exitCode).toBe(2);
  });
});
