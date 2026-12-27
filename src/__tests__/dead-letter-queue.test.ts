import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { prisma } from '../db.js';
import { env } from '../env.js';
import {
  DEAD_LETTER_AFTER_ATTEMPTS,
  listDeadLetters,
  replayDeadLetters,
  retryFailed,
  serializeRaw,
  showDeadLetter,
} from '../stellar/failed.js';

const sym = (s: string): xdr.ScVal => nativeToScVal(s, { type: 'symbol' });

function failingRaw(id = 'dead-1') {
  return serializeRaw({
    id,
    contractId: env.REGISTRY_CONTRACT_ID,
    txHash: 'd'.repeat(64),
    ledger: 101,
    ledgerClosedAt: '2026-10-01T00:00:00Z',
    topic: [sym('provider_status_changed')],
    value: nativeToScVal({ status: 1 }),
  } as never);
}

async function seedFailed(id = 'dead-1', attempts = DEAD_LETTER_AFTER_ATTEMPTS - 1) {
  const now = new Date();
  await prisma.failedEvent.create({
    data: {
      id,
      name: 'provider_status_changed',
      ledger: 101,
      raw: failingRaw(id),
      error: 'initial failure',
      attempts,
      firstSeen: now,
      lastSeen: now,
    },
  });
}

beforeEach(async () => {
  await prisma.deadLetterEvent.deleteMany();
  await prisma.failedEvent.deleteMany();
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe('dead-letter queue (#439)', () => {
  it('moves an event that reaches the retry threshold into DeadLetterEvent', async () => {
    await seedFailed();

    const result = await retryFailed(async () => {
      throw new Error('still broken');
    });

    expect(result).toEqual({ retried: 1, recovered: 0, remaining: 1 });
    const failed = await prisma.failedEvent.findUniqueOrThrow({ where: { id: 'dead-1' } });
    expect(failed.resolvedAt).toBeInstanceOf(Date);
    expect(failed.attempts).toBe(DEAD_LETTER_AFTER_ATTEMPTS);

    const dead = await prisma.deadLetterEvent.findUniqueOrThrow({ where: { id: 'dead-1' } });
    expect(dead).toMatchObject({
      name: 'provider_status_changed',
      ledger: 101,
      attempts: DEAD_LETTER_AFTER_ATTEMPTS,
      error: 'still broken',
      resolvedAt: null,
    });
    expect(JSON.parse(dead.raw)).toMatchObject({ id: 'dead-1', ledger: 101 });
  });

  it('lists and shows unresolved dead letters with their error and decoded event', async () => {
    await seedFailed();
    await retryFailed(async () => {
      throw new Error('still broken');
    });

    const list = await listDeadLetters();
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ id: 'dead-1', attempts: DEAD_LETTER_AFTER_ATTEMPTS });

    const shown = await showDeadLetter('dead-1');
    expect(shown).toMatchObject({ id: 'dead-1', error: 'still broken' });
    expect(shown?.decoded?.name).toBe('provider_status_changed');
    expect(await showDeadLetter('missing')).toBeNull();
  });

  it('replays a dead letter and marks it resolved only when apply succeeds', async () => {
    await seedFailed();
    await retryFailed(async () => {
      throw new Error('still broken');
    });

    const failedReplay = await replayDeadLetters(async () => {
      throw new Error('still broken after replay');
    });
    expect(failedReplay).toEqual({ retried: 1, recovered: 0, remaining: 1 });
    const stillOpen = await prisma.deadLetterEvent.findUniqueOrThrow({
      where: { id: 'dead-1' },
    });
    expect(stillOpen.resolvedAt).toBeNull();
    expect(stillOpen.attempts).toBe(DEAD_LETTER_AFTER_ATTEMPTS + 1);
    expect(stillOpen.error).toBe('still broken after replay');

    const applied: string[] = [];
    const recovered = await replayDeadLetters(async (event) => {
      applied.push(event.id);
    });
    expect(recovered).toEqual({ retried: 1, recovered: 1, remaining: 0 });
    expect(applied).toEqual(['dead-1']);
    const resolved = await prisma.deadLetterEvent.findUniqueOrThrow({ where: { id: 'dead-1' } });
    expect(resolved.resolvedAt).toBeInstanceOf(Date);
    expect(await listDeadLetters()).toEqual([]);
  });

  it('keeps retrying events whose attempts are still below the threshold', async () => {
    await seedFailed('dead-2', 1);

    await retryFailed(async () => {
      throw new Error('not yet');
    });

    expect(await prisma.deadLetterEvent.findUnique({ where: { id: 'dead-2' } })).toBeNull();
    const failed = await prisma.failedEvent.findUniqueOrThrow({ where: { id: 'dead-2' } });
    expect(failed.resolvedAt).toBeNull();
    expect(failed.attempts).toBe(2);
    expect(failed.error).toBe('not yet');
  });
});
