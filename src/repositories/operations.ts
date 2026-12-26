import { prisma } from '../db.js';

/** Rejects when the database cannot answer at all. */
export async function pingDatabase(): Promise<void> {
  await prisma.$queryRaw`SELECT 1`;
}

/** The single cursor row, or null before the indexer first ran. */
export function findIndexerState() {
  return prisma.indexerState.findUnique({ where: { id: 1 } });
}

/** Events that failed to project and were neither retried nor resolved. */
export function countUnresolvedFailedEvents(): Promise<number> {
  return prisma.failedEvent.count({ where: { resolvedAt: null } });
}

export function countReconcileMismatches(): Promise<number> {
  return prisma.reconcileMismatch.count();
}
