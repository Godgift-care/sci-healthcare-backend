import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../db.js';
import { deploymentsDetected } from '../lib/metrics.js';
import {
  recordDeploymentDetected,
  subscribeOperationalEvents,
  type DeploymentDetectedEvent,
} from '../lib/operational-events.js';
import { Indexer } from '../stellar/indexer.js';
import type { IndexerLease } from '../stellar/lease.js';

/**
 * A new contract deployment is announced (#407): the indexer counts it and
 * emits an operational event carrying the new contract id, once, not once per
 * boot and not once per replica.
 */

function log(): FastifyBaseLogger {
  return {
    info: () => {},
    warn: () => {},
    error: () => {},
    debug: () => {},
  } as unknown as FastifyBaseLogger;
}

/** A lease this process always holds; the deployment check does not need a database race. */
const lease = {
  owner: 'test-indexer',
  ttlMs: 30_000,
  acquire: async () => true,
  refresh: async () => true,
  release: async () => {},
} as unknown as IndexerLease;

function counterValue(events: readonly DeploymentDetectedEvent[], contract: string): number {
  return events.filter((event) => event.contract === contract).length;
}

beforeEach(async () => {
  await prisma.deployment.deleteMany();
  await prisma.indexerState.deleteMany();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('deployment detection (#407)', () => {
  it('increments the metric and records an event with the new contract id exactly once', async () => {
    const events: DeploymentDetectedEvent[] = [];
    const unsubscribe = subscribeOperationalEvents((event) => events.push(event as never));
    try {
      const rpcServer = {
        getLatestLedger: async () => ({ sequence: 100 }),
        getEvents: async () => ({ events: [], cursor: null, latestLedger: 100 }),
        getHealth: async () => ({ status: 'healthy', latestLedger: 100, oldestLedger: 1 }),
      };
      const indexer = new Indexer(log(), { lease, rpcServer: rpcServer as never });
      await indexer.start();
      await indexer.stop();

      expect(events).toHaveLength(3);
      expect(new Set(events.map((event) => event.type))).toEqual(new Set(['deployment_detected']));
      for (const event of events) {
        expect(event.contractId).toHaveLength(56);
        expect(event.detectedAt).toMatch(/T.*Z$/);
      }
      expect(counterValue(events, 'registry')).toBe(1);
      expect(counterValue(events, 'voucher')).toBe(1);
      expect(counterValue(events, 'receipt')).toBe(1);

      const metric = await deploymentsDetected.get();
      const total = metric.values.reduce((sum, value) => sum + value.value, 0);
      expect(total).toBe(3);

      // A second boot sees the rows it wrote and announces nothing new.
      events.length = 0;
      const again = new Indexer(log(), { lease, rpcServer: rpcServer as never });
      await again.start();
      await again.stop();
      expect(events).toEqual([]);
    } finally {
      unsubscribe();
    }
  });

  it('records an event for a contract family it does not know', () => {
    const events: DeploymentDetectedEvent[] = [];
    const unsubscribe = subscribeOperationalEvents((event) => events.push(event as never));
    try {
      const event = recordDeploymentDetected({
        contractId: 'C'.padEnd(56, 'Z'),
        contract: 'other',
        fromLedger: 42,
      });
      expect(event).toMatchObject({
        type: 'deployment_detected',
        contract: 'other',
        fromLedger: 42,
      });
      expect(events).toHaveLength(1);
    } finally {
      unsubscribe();
    }
  });
});
