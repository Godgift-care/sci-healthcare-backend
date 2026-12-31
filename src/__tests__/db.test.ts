import { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';

import {
  buildDatabaseUrl,
  connectFailureReason,
  DatabaseUnavailableError,
  disconnect,
  waitForDatabase,
} from '../db.js';

describe('waitForDatabase', () => {
  it('succeeds after repeated failures', async () => {
    let attempts = 0;
    const waits: number[] = [];
    const client = {
      $connect: async () => {
        attempts += 1;
        if (attempts < 3) throw new Error(`offline ${attempts}`);
      },
    };

    await waitForDatabase(client, 10_000, async (ms) => {
      waits.push(ms);
    });

    expect(attempts).toBe(3);
    expect(waits).toEqual([1000, 2000]);
  });

  it('fails once with a clear deadline error', async () => {
    const client = {
      $connect: async () => {
        throw new Error('database refused connection');
      },
    };

    await expect(waitForDatabase(client, 150, async () => {})).rejects.toThrow(
      'Database did not become reachable within 150ms: unrecognised connection error',
    );
  });

  it('explains a known Prisma connection error without echoing it', async () => {
    const client = {
      $connect: async () => {
        throw Object.assign(
          new Error("Can't reach database server at `postgresql://sci:s3cret@db.example:5432`"),
          { errorCode: 'P1001' },
        );
      },
    };

    const err = await waitForDatabase(client, 50, async () => {}).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(DatabaseUnavailableError);
    const { reason, message } = err as DatabaseUnavailableError;
    expect(reason).toMatch(/^P1001: can't reach the database server/);
    expect(message).toContain(reason);
    expect(message).not.toContain('s3cret');
    expect(message).not.toContain('db.example');
  });

  it('maps each known code and falls back for the rest', () => {
    expect(connectFailureReason({ errorCode: 'P1000' })).toMatch(/^P1000: authentication failed/);
    expect(connectFailureReason({ errorCode: 'P1003' })).toMatch(/does not exist/);
    expect(connectFailureReason({ errorCode: 'P9999' })).toBe('unrecognised connection error');
    expect(connectFailureReason(new Error('boom'))).toBe('unrecognised connection error');
    expect(connectFailureReason(null)).toBe('unrecognised connection error');
    expect(connectFailureReason(undefined)).toBe('no connection attempt completed');
  });
});

describe('buildDatabaseUrl', () => {
  it('applies connection_limit and statement_timeout to a Postgres URL', () => {
    const raw = 'postgresql://sci:sci@localhost:5432/sci_healthcare';
    const result = buildDatabaseUrl(raw, {
      poolSize: 5,
      statementTimeoutMs: 10000,
    });

    const parsed = new URL(result);
    expect(parsed.searchParams.get('connection_limit')).toBe('5');
    expect(parsed.searchParams.get('statement_timeout')).toBe('10000');
    expect(parsed.searchParams.get('pgbouncer')).toBeNull();
    expect(parsed.protocol).toBe('postgresql:');
    expect(parsed.host).toBe('localhost:5432');
    expect(parsed.pathname).toBe('/sci_healthcare');
  });

  it('enables PgBouncer compatibility only when asked', () => {
    const raw = 'postgresql://sci:sci@localhost:5432/sci_healthcare';
    const parsed = new URL(buildDatabaseUrl(raw, { pgbouncer: true }));
    expect(parsed.searchParams.get('pgbouncer')).toBe('true');
  });

  it('can remove a PgBouncer parameter carried by the URL', () => {
    const raw = 'postgresql://sci:sci@localhost:5432/sci_healthcare?pgbouncer=true';
    const parsed = new URL(buildDatabaseUrl(raw, { pgbouncer: false }));
    expect(parsed.searchParams.get('pgbouncer')).toBeNull();
  });

  it('preserves existing query parameters on a Postgres URL', () => {
    const raw =
      'postgresql://sci:sci@localhost:5432/sci_healthcare?schema=public&sslmode=require&pgbouncer=true';
    const result = buildDatabaseUrl(raw, {
      poolSize: 10,
      statementTimeoutMs: 5000,
    });

    const parsed = new URL(result);
    expect(parsed.searchParams.get('schema')).toBe('public');
    expect(parsed.searchParams.get('sslmode')).toBe('require');
    expect(parsed.searchParams.get('pgbouncer')).toBe('true');
    expect(parsed.searchParams.get('connection_limit')).toBe('10');
    expect(parsed.searchParams.get('statement_timeout')).toBe('5000');
  });

  it('overwrites existing parameters if already in the Postgres URL', () => {
    const raw =
      'postgresql://sci:sci@localhost:5432/sci_healthcare?connection_limit=2&statement_timeout=1000';
    const result = buildDatabaseUrl(raw, {
      poolSize: 8,
      statementTimeoutMs: 15000,
    });

    const parsed = new URL(result);
    expect(parsed.searchParams.get('connection_limit')).toBe('8');
    expect(parsed.searchParams.get('statement_timeout')).toBe('15000');
  });

  it('leaves SQLite URLs completely untouched', () => {
    const sqliteUrls = ['file:./dev.db', 'file:../prisma/test.db', 'sqlite:./local.db'];

    for (const raw of sqliteUrls) {
      const result = buildDatabaseUrl(raw, {
        poolSize: 5,
        statementTimeoutMs: 10000,
      });
      expect(result).toBe(raw);
    }
  });

  it('returns raw URL unchanged when no options are provided', () => {
    const raw = 'postgresql://sci:sci@localhost:5432/sci_healthcare';
    expect(buildDatabaseUrl(raw)).toBe(raw);
    expect(buildDatabaseUrl(raw, {})).toBe(raw);
  });

  it('does not enable PgBouncer transaction-mode compatibility by default', () => {
    const raw = 'postgresql://sci:sci@localhost:5432/sci_healthcare';
    expect(new URL(buildDatabaseUrl(raw)).searchParams.get('pgbouncer')).toBeNull();
    expect(new URL(buildDatabaseUrl(raw, {})).searchParams.get('pgbouncer')).toBeNull();
  });

  it('returns malformed postgres URL unchanged instead of throwing', () => {
    const malformed = 'postgresql://[::1';
    expect(buildDatabaseUrl(malformed, { poolSize: 5 })).toBe(malformed);
  });
});

describe('disconnect and default waitForDatabase sleep', () => {
  it('disconnect closes every underlying client it built', async () => {
    // disconnect() closes each base client createPrismaClient() built (#409),
    // not only the default one, so spy where they all inherit $disconnect.
    let owner: object | null = PrismaClient.prototype;
    while (owner && !Object.getOwnPropertyNames(owner).includes('$disconnect')) {
      owner = Object.getPrototypeOf(owner) as object | null;
    }
    const spy = vi
      .spyOn(owner as { $disconnect: () => Promise<void> }, '$disconnect')
      .mockResolvedValue();
    try {
      await disconnect();
      // Every base built so far: the default one, plus any route-class
      // clients created lazily on first use.
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('uses the default sleep helper when retrying within the deadline', async () => {
    let attempts = 0;
    const connector = {
      $connect: async () => {
        attempts += 1;
        throw new Error('still booting');
      },
    };
    await expect(waitForDatabase(connector, 20)).rejects.toThrow(
      'Database did not become reachable within 20ms',
    );
    expect(attempts).toBeGreaterThanOrEqual(1);
  });
});
