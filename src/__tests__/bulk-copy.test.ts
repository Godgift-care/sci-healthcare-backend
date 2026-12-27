import { describe, expect, it } from 'vitest';

import {
  bulkLoadRows,
  escapeCopyValue,
  isPostgresConnectionString,
  quoteIdentifier,
  toCopyText,
} from '../lib/bulk-copy.js';

describe('bulk copy text format (#412)', () => {
  it('escapes COPY text values', () => {
    expect(escapeCopyValue(null)).toBe('\\N');
    expect(escapeCopyValue(undefined)).toBe('\\N');
    expect(escapeCopyValue('a\tb\nc\\d\r')).toBe('a\\tb\\nc\\\\d\\r');
    expect(escapeCopyValue(true)).toBe('t');
    expect(escapeCopyValue(false)).toBe('f');
    expect(escapeCopyValue(42n)).toBe('42');
    expect(escapeCopyValue(new Date('2026-12-01T10:00:01.250Z'))).toBe('2026-12-01 10:00:01.250');
    expect(escapeCopyValue({ a: 1 })).toBe('{"a":1}');
    expect(escapeCopyValue(Buffer.from('ab'))).toBe('\\\\x6162');
  });

  it('serialises columns in order and quotes identifiers', () => {
    expect(
      toCopyText(
        ['id', 'name'],
        [
          { id: 1, name: 'one' },
          { id: 2, name: null },
        ],
      ),
    ).toBe('1\tone\n2\t\\N\n');
    expect(quoteIdentifier('ContractEvent')).toBe('"ContractEvent"');
    expect(quoteIdentifier('weird"name')).toBe('"weird""name"');
  });

  it('uses the insert fallback on SQLite and for small batches', async () => {
    const rows = Array.from({ length: 5 }, (_, i) => ({ id: String(i), name: `n${i}` }));
    let inserted: readonly unknown[] = [];
    const result = await bulkLoadRows({
      table: 'Thing',
      columns: ['id', 'name'],
      rows,
      fallback: async (batch) => {
        inserted = batch;
      },
    });
    expect(result).toEqual({ mode: 'insert', count: 5 });
    expect(inserted).toBe(rows);
  });

  it('returns without inserting when there are no rows', async () => {
    let called = false;
    const result = await bulkLoadRows({
      table: 'Thing',
      columns: ['id'],
      rows: [],
      fallback: async () => {
        called = true;
      },
    });
    expect(result).toEqual({ mode: 'insert', count: 0 });
    expect(called).toBe(false);
  });

  it('recognises Postgres connection strings', () => {
    expect(isPostgresConnectionString('postgres://u:p@h/db')).toBe(true);
    expect(isPostgresConnectionString('postgresql://u:p@h/db')).toBe(true);
    expect(isPostgresConnectionString('file:./test.db')).toBe(false);
  });
});
