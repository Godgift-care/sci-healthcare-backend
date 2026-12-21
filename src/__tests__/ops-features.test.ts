import type { FastifyInstance } from 'fastify';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { env } from '../env.js';
import { AUDIT_ACTIONS, listAuditEntries, recordAudit, recordStateChange } from '../lib/audit.js';
import { degradedStatus, resetDegradedCache } from '../lib/degraded.js';
import { recordStartupOpsState } from '../lib/ops-audit.js';
import { server } from '../stellar/client.js';

let app: FastifyInstance;

beforeAll(async () => {
  app = await buildApp({ logger: false });
});

afterAll(async () => {
  await app.close();
});

beforeEach(async () => {
  // Test-only cleanup: the application client refuses AuditLog deletes.
  await prisma.$executeRawUnsafe('DELETE FROM "AuditLog"');
  await prisma.indexerState.upsert({
    where: { id: 1 },
    create: { id: 1, lastLedger: 100 },
    update: { lastLedger: 100 },
  });
});

afterEach(() => {
  vi.restoreAllMocks();
  resetDegradedCache();
});

describe('structured audit log (#385)', () => {
  it('records who did what and when, newest first and filterable', async () => {
    const created = await recordAudit({
      action: AUDIT_ACTIONS.INDEXER_PAUSE,
      actor: 'alice',
      target: 'indexer',
      details: { lastLedger: 42 },
    });
    expect(created.action).toBe('indexer.pause');
    expect(created.actor).toBe('alice');
    expect(created.details).toEqual({ lastLedger: 42 });
    expect(Number.isNaN(Date.parse(created.createdAt))).toBe(false);

    await recordAudit({
      action: AUDIT_ACTIONS.INDEXER_RESUME,
      actor: 'bob',
      target: 'indexer',
      details: { lastLedger: 42 },
    });
    const all = await listAuditEntries();
    expect(all.map((e) => e.action)).toEqual(['indexer.resume', 'indexer.pause']);
    expect((await listAuditEntries({ actor: 'alice' })).map((e) => e.actor)).toEqual(['alice']);
  });

  it('rejects updates and deletes so entries stay immutable', async () => {
    const entry = await recordAudit({ action: AUDIT_ACTIONS.INDEXER_PAUSE, actor: 'alice' });
    await expect(
      prisma.auditLog.update({ where: { id: entry.id }, data: { actor: 'mallory' } }),
    ).rejects.toThrow(/append-only/);
    await expect(prisma.auditLog.delete({ where: { id: entry.id } })).rejects.toThrow(
      /append-only/,
    );
  });

  it('deduplicates unchanged startup state and records a secret rotation', async () => {
    await recordStateChange(AUDIT_ACTIONS.MAINTENANCE_DISABLED, 'maintenance', { enabled: false });
    expect(
      await recordStateChange(AUDIT_ACTIONS.MAINTENANCE_DISABLED, 'maintenance', {
        enabled: false,
      }),
    ).toBe(false);
    await recordStartupOpsState();
    const entries = await listAuditEntries({ target: 'webhook-secrets' });
    expect(entries).toHaveLength(1);
    expect(entries[0]?.action).toBe(AUDIT_ACTIONS.SECRETS_ROTATED);
    expect(entries[0]?.details).not.toHaveProperty('secret');
  });
});

describe('read-only degraded mode (#389)', () => {
  it('serves stale headers and shed expensive routes, then resumes when caught up', async () => {
    const previous = env.DEGRADED_LAG_LEDGERS;
    env.DEGRADED_LAG_LEDGERS = 10;
    try {
      vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 500 } as never);
      const status = await degradedStatus();
      expect(status.degraded).toBe(true);
      expect(status.lagLedgers).toBe(400);

      const shed = await app.inject({ method: 'GET', url: '/stats' });
      expect(shed.statusCode).toBe(503);
      expect(shed.headers['x-indexer-degraded']).toBe('true');
      expect(shed.headers['x-data-stale']).toBe('true');
      expect(shed.json()).toMatchObject({ error: 'degraded_mode', degraded: true });

      const read = await app.inject({ method: 'GET', url: '/providers' });
      expect(read.statusCode).toBe(200);
      expect(read.headers['x-indexer-degraded']).toBe('true');
      expect(read.headers['x-staleness-banner']).toContain('Data is stale');
      expect(read.json()).toMatchObject({ _meta: { degraded: true, stale: true } });

      const exempt = await app.inject({ method: 'GET', url: '/health' });
      expect(exempt.statusCode).toBe(200);
      expect(exempt.headers['x-indexer-degraded']).toBeUndefined();

      vi.spyOn(server, 'getLatestLedger').mockResolvedValue({ sequence: 101 } as never);
      const recovered = await app.inject({ method: 'GET', url: '/stats' });
      expect(recovered.statusCode).toBe(200);
      expect(recovered.headers['x-indexer-degraded']).toBeUndefined();
    } finally {
      env.DEGRADED_LAG_LEDGERS = previous;
    }
  });
});
