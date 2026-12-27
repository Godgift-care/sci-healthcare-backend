import type { FailedEvent } from '@prisma/client';

import { prisma } from '../db.js';

/** Rejects when the database cannot answer at all. */
export async function pingDatabase(): Promise<void> {
  await prisma.$queryRaw`SELECT 1`;
}

/** The single cursor row, or null before the indexer first ran. */
export function findIndexerState() {
  return prisma.indexerState.findUnique({ where: { id: 1 } });
}

/**
 * Sets the indexer pause flag, returning the saved cursor and the new state,
 * or null when the indexer has never run.
 */
export async function setIndexerPaused(
  paused: boolean,
): Promise<{ paused: boolean; lastLedger: number } | null> {
  const state = await prisma.indexerState.findUnique({ where: { id: 1 } });
  if (!state) return null;
  await prisma.indexerState.update({ where: { id: 1 }, data: { paused } });
  return { paused, lastLedger: state.lastLedger };
}

/** Events that failed to project and were neither retried nor resolved. */
export function countUnresolvedFailedEvents(): Promise<number> {
  return prisma.failedEvent.count({ where: { resolvedAt: null } });
}

/**
 * Unresolved projection failures, newest first, one page at a time. `after`
 * narrows to the rows beyond a cursor; `take` is the caller's limit plus one,
 * so the route can tell whether another page follows.
 */
export function listUnresolvedFailedEvents(
  after: { lastSeen: Date; id: string } | null,
  take: number,
): Promise<FailedEvent[]> {
  const beyondCursor = after
    ? {
        OR: [
          { lastSeen: { lt: after.lastSeen } },
          { lastSeen: after.lastSeen, id: { lt: after.id } },
        ],
      }
    : {};
  return prisma.failedEvent.findMany({
    where: { resolvedAt: null, ...beyondCursor },
    orderBy: [{ lastSeen: 'desc' }, { id: 'desc' }],
    take,
  });
}

/** One failed event by id, resolved ones included; the caller decides. */
export function findFailedEvent(id: string): Promise<FailedEvent | null> {
  return prisma.failedEvent.findUnique({ where: { id } });
}

export function countReconcileMismatches(): Promise<number> {
  return prisma.reconcileMismatch.count();
}
