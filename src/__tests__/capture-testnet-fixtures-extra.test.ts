import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { xdr } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it, vi } from 'vitest';

const { mockServer } = vi.hoisted(() => ({
  mockServer: { getEvents: vi.fn(), getHealth: vi.fn() },
}));
vi.mock('../stellar/client.js', () => ({ server: mockServer }));

import {
  getEventsWindow,
  main,
  parseArgs,
  scanWindow,
  scValBase64,
} from '../scripts/capture-testnet-fixtures.js';

const sym = (s: string): string => xdr.ScVal.scvSymbol(s).toXDR('base64');

afterEach(() => {
  mockServer.getEvents.mockReset();
  mockServer.getHealth.mockReset();
  process.exitCode = undefined;
});

describe('capture-testnet-fixtures extra branches', () => {
  it('parses custom options and rejects an invalid window', () => {
    const out = path.join(tmpdir(), 'capture-out');
    expect(
      parseArgs([
        '--out',
        out,
        '--window',
        '25',
        '--max-ledgers',
        '100',
        '--contract',
        'C1',
        '--contract',
        'C2',
      ]),
    ).toEqual({ outDir: out, window: 25, maxLedgers: 100, contracts: ['C1', 'C2'] });
    expect(parseArgs(['--window']).window).toBe(500);
    expect(() => parseArgs(['--window', '0'])).toThrow('between 1 and 500');
    expect(() => parseArgs(['--window', '501'])).toThrow('between 1 and 500');
  });

  it('accepts base64 strings and ScVal values', () => {
    expect(scValBase64('AAAA')).toBe('AAAA');
    expect(typeof scValBase64(xdr.ScVal.scvVoid())).toBe('string');
  });

  it('handles non-Error and unrecognised getEvents window failures', async () => {
    mockServer.getEvents.mockRejectedValueOnce('boom');
    await expect(getEventsWindow(1, 10, [])).rejects.toBe('boom');
    mockServer.getEvents.mockRejectedValueOnce(new Error('something else'));
    await expect(getEventsWindow(1, 10, [])).rejects.toThrow('something else');
  });

  it('pages through a full result window until a short page', async () => {
    const full = Array.from({ length: 200 }, (_, i) => ({
      id: `e${i}`,
      txHash: 'aa',
      contractId: 'CC',
      topic: [sym('some_unknown_event')],
      value: xdr.ScVal.scvVoid(),
      ledger: 1,
      ledgerClosedAt: '2026-01-01T00:00:00Z',
    }));
    mockServer.getEvents
      .mockResolvedValueOnce({ events: full, cursor: 'next', latestLedger: 10 })
      .mockResolvedValueOnce({ events: [], cursor: 'next', latestLedger: 10 });
    const found = new Map();
    await scanWindow(1, 10, ['CC'], found);
    expect(found.size).toBe(0);
    expect(mockServer.getEvents).toHaveBeenCalledTimes(2);
    expect(mockServer.getEvents).toHaveBeenLastCalledWith(
      expect.objectContaining({ cursor: 'next', limit: 200 }),
    );
  });

  it('main writes captures and flags missing fixture types', async () => {
    const dir = mkdtempSync(path.join(tmpdir(), 'capture-main-'));
    const originalArgv = process.argv;
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      process.argv = ['node', 'capture', '--out', dir, '--window', '1', '--max-ledgers', '1'];
      mockServer.getHealth.mockResolvedValueOnce({ oldestLedger: 1, latestLedger: 1 });
      mockServer.getEvents.mockResolvedValueOnce({
        events: [
          {
            id: '1#0',
            txHash: 'aa',
            contractId: 'CC',
            topic: [sym('dripped')],
            value: xdr.ScVal.scvMap([]),
            ledger: 1,
            ledgerClosedAt: '2026-01-01T00:00:00Z',
          },
        ],
        cursor: 'c',
      });
      await main();
      expect(process.exitCode).toBe(1);
      expect(
        JSON.parse(readFileSync(path.join(dir, 'dripped.json'), 'utf8'))._provenance,
      ).toBeDefined();
    } finally {
      process.argv = originalArgv;
      stdout.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
