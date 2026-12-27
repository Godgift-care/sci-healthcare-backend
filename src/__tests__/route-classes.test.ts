import { describe, expect, it } from 'vitest';

import {
  buildDatabaseUrl,
  databaseUrlForRouteClass,
  routeClassForPath,
  statementTimeoutMsForRouteClass,
} from '../db.js';

describe('per-route-class statement timeouts (#409)', () => {
  it('classifies list, stats and export paths, including the /v1 prefix', () => {
    expect(routeClassForPath('/v1/vouchers?provider=G')).toBe('list');
    expect(routeClassForPath('/v1/providers/abc')).toBe('list');
    expect(routeClassForPath('/v1/stats/daily')).toBe('stats');
    expect(routeClassForPath('/v1/stats')).toBe('stats');
    expect(routeClassForPath('/v1/vouchers.csv?provider=G')).toBe('export');
    expect(routeClassForPath('/receipts.csv?provider=G')).toBe('export');
    expect(routeClassForPath('/v1/health')).toBe('default');
    expect(routeClassForPath('/v1/stream?voucher=1')).toBe('default');
  });

  it('uses a tighter list/stat budget and a longer export budget', () => {
    const list = statementTimeoutMsForRouteClass('list', {
      DATABASE_STATEMENT_TIMEOUT_MS: 10_000,
      DATABASE_STATEMENT_TIMEOUT_LIST_MS: 2_000,
      DATABASE_STATEMENT_TIMEOUT_STATS_MS: 4_000,
      DATABASE_STATEMENT_TIMEOUT_EXPORT_MS: 30_000,
    });
    const stats = statementTimeoutMsForRouteClass('stats', {
      DATABASE_STATEMENT_TIMEOUT_MS: 10_000,
      DATABASE_STATEMENT_TIMEOUT_LIST_MS: 2_000,
      DATABASE_STATEMENT_TIMEOUT_STATS_MS: 4_000,
      DATABASE_STATEMENT_TIMEOUT_EXPORT_MS: 30_000,
    });
    const exp = statementTimeoutMsForRouteClass('export', {
      DATABASE_STATEMENT_TIMEOUT_MS: 10_000,
      DATABASE_STATEMENT_TIMEOUT_LIST_MS: 2_000,
      DATABASE_STATEMENT_TIMEOUT_STATS_MS: 4_000,
      DATABASE_STATEMENT_TIMEOUT_EXPORT_MS: 30_000,
    });
    expect(list).toBe(2_000);
    expect(stats).toBe(4_000);
    expect(exp).toBe(30_000);
    expect(list).toBeLessThan(stats);
    expect(stats).toBeLessThan(exp);
  });

  it('adds statement_timeout per class to Postgres URLs and leaves SQLite alone', () => {
    const raw = 'postgresql://u:p@db.example:5432/app?schema=public';
    expect(databaseUrlForRouteClass('list', raw)).toContain('statement_timeout=3000');
    expect(databaseUrlForRouteClass('stats', raw)).toContain('statement_timeout=5000');
    expect(databaseUrlForRouteClass('export', raw)).toContain('statement_timeout=60000');
    expect(databaseUrlForRouteClass('list', 'file:./dev.db')).toBe('file:./dev.db');
    expect(buildDatabaseUrl(raw, { statementTimeoutMs: 1234 })).toContain('statement_timeout=1234');
  });
});
