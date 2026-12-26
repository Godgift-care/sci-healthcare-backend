/**
 * Named checkpoints of the read model, for reproducing indexing bugs (#425).
 *
 * A checkpoint is an ordinary snapshot file, cursor included. Rewinding swaps
 * the read model for it in one transaction, so the indexer resumes from the
 * checkpoint's ledger with the state it had then.
 */
import { access, mkdir } from 'node:fs/promises';
import path from 'node:path';

import type { PrismaClient } from '@prisma/client';

import { prisma } from '../db.js';
import { importSnapshot, readSnapshot, writeSnapshot } from './snapshot.js';

export const DEFAULT_CHECKPOINT_DIR = 'checkpoints';

export function checkpointFile(name: string, dir = DEFAULT_CHECKPOINT_DIR): string {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)) {
    throw new Error('A checkpoint name may use letters, digits, ".", "_" and "-" (64 at most)');
  }
  return path.join(dir, `${name}.json.gz`);
}

/**
 * Both operations need a stopped cursor: paused, so no new cycle starts, and
 * with no live lease, so no cycle is still running.
 */
async function assertIndexerIdle(client: PrismaClient): Promise<void> {
  const state = await client.indexerState.findUnique({ where: { id: 1 } });
  if (!state) throw new Error('IndexerState does not exist; start the indexer once first');
  if (!state.paused) throw new Error('Pause the indexer first (npm run indexer:pause)');
  if (state.leaseOwner && state.leaseExpiresAt && state.leaseExpiresAt > new Date()) {
    throw new Error('An indexer still holds the lease; stop it or wait for the lease to expire');
  }
}

export async function createCheckpoint(
  name: string,
  dir = DEFAULT_CHECKPOINT_DIR,
  client: PrismaClient = prisma,
): Promise<{ file: string; ledger: number }> {
  const file = checkpointFile(name, dir);
  await assertIndexerIdle(client);
  const exists = await access(file).then(
    () => true,
    () => false,
  );
  if (exists) throw new Error(`Checkpoint "${name}" already exists`);
  await mkdir(dir, { recursive: true });
  const snapshot = await writeSnapshot(file, client);
  return { file, ledger: Number(snapshot.cursor?.lastLedger) };
}

/** Replaces the read model with a checkpoint. The indexer is left paused. */
export async function rewindToCheckpoint(
  name: string,
  dir = DEFAULT_CHECKPOINT_DIR,
  client: PrismaClient = prisma,
): Promise<{ ledger: number }> {
  const file = checkpointFile(name, dir);
  await assertIndexerIdle(client);
  const snapshot = await readSnapshot(file);
  await importSnapshot(snapshot, client, { replace: true });
  // The lease recorded in the file belonged to a process that is long gone.
  await client.indexerState.update({
    where: { id: 1 },
    data: { paused: true, leaseOwner: null, leaseExpiresAt: null },
  });
  return { ledger: Number(snapshot.cursor?.lastLedger) };
}
