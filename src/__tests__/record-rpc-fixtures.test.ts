import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { parseRecordArgs, recordRpcPages } from '../scripts/record-rpc-fixtures.js';

describe('record-rpc-fixtures script', () => {
  it('parses defaults and custom arguments', () => {
    const defaults = parseRecordArgs([]);
    expect(defaults.startLedger).toBeGreaterThanOrEqual(1);
    expect(defaults.pageSize).toBe(100);
    expect(defaults.maxPages).toBe(5);
    expect(defaults.outDir).toContain('rpc-replay');

    const custom = parseRecordArgs([
      '--from',
      '123',
      '--page-size',
      '25',
      '--max-pages',
      '2',
      '--out',
      '/tmp/record-out',
      '--unknown',
      'ignored',
    ]);
    expect(custom).toEqual({
      startLedger: 123,
      pageSize: 25,
      maxPages: 2,
      outDir: '/tmp/record-out',
    });

    // Options without a following value are ignored.
    expect(parseRecordArgs(['--from']).startLedger).toBe(defaults.startLedger);
  });

  it('writes pages until a short page or missing cursor, following cursors', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'rpc-fixtures-'));
    try {
      const events = [{ id: 'e1' }, { id: 'e2' }];
      const source = {
        getEvents: vi
          .fn()
          .mockResolvedValueOnce({ events, latestLedger: 50, cursor: 'c1' })
          .mockResolvedValueOnce({ events: [{ id: 'e3' }], latestLedger: 51, cursor: 'c2' })
          .mockResolvedValueOnce({ events, latestLedger: 52, cursor: '' }),
        getLatestLedger: vi.fn(async () => ({ sequence: 52 })),
      };

      const pages = await recordRpcPages(source as never, {
        startLedger: 10,
        pageSize: 2,
        maxPages: 10,
        outDir,
        contracts: ['CUSTOM_CONTRACT'],
      });

      // First is full -> follow cursor; second short -> stop before third.
      expect(pages).toBe(2);
      expect(source.getEvents).toHaveBeenCalledTimes(2);
      expect(source.getEvents).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({
          startLedger: 10,
          limit: 2,
          filters: [{ type: 'contract', contractIds: ['CUSTOM_CONTRACT'] }],
        }),
      );
      expect(source.getEvents).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({
          cursor: 'c1',
          limit: 2,
          filters: [{ type: 'contract', contractIds: ['CUSTOM_CONTRACT'] }],
        }),
      );

      const first = JSON.parse(readFileSync(path.join(outDir, 'page-1.json'), 'utf8'));
      const second = JSON.parse(readFileSync(path.join(outDir, 'page-2.json'), 'utf8'));
      expect(first._provenance).toMatchObject({
        source: 'soroban-rpc.getEvents',
        startLedger: 10,
        page: 1,
      });
      expect(first.response).toEqual({ events, latestLedger: 50, cursor: 'c1' });
      expect(second.response.events).toEqual([{ id: 'e3' }]);
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });

  it('stops on a full page with no cursor and handles zero max pages', async () => {
    const outDir = mkdtempSync(path.join(tmpdir(), 'rpc-fixtures-'));
    try {
      const source = {
        getEvents: vi.fn(async () => ({
          events: [{ id: 'e1' }],
          latestLedger: 5,
          cursor: '',
        })),
      };
      expect(
        await recordRpcPages(source as never, {
          startLedger: 1,
          pageSize: 1,
          maxPages: 5,
          outDir,
        }),
      ).toBe(1);
      expect(source.getEvents).toHaveBeenCalledTimes(1);

      const zeroSource = { getEvents: vi.fn() };
      expect(
        await recordRpcPages(zeroSource as never, {
          startLedger: 1,
          pageSize: 10,
          maxPages: 0,
          outDir,
        }),
      ).toBe(0);
      expect(zeroSource.getEvents).not.toHaveBeenCalled();
    } finally {
      rmSync(outDir, { recursive: true, force: true });
    }
  });
});
