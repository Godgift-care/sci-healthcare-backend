import { nativeToScVal, xdr } from '@stellar/stellar-sdk';
import { afterEach, describe, expect, it } from 'vitest';

import { prisma } from '../db.js';
import { env } from '../env.js';
import { recordFailure, retryFailed, serializeRaw, showFailed } from '../stellar/failed.js';

const sym = (s: string): xdr.ScVal => nativeToScVal(s, { type: 'symbol' });

function rawEvent(overrides: Record<string, unknown> = {}) {
  return {
    id: 'evt-1',
    contractId: env.REGISTRY_CONTRACT_ID,
    txHash: 'd'.repeat(64),
    ledger: 101,
    ledgerClosedAt: '2026-10-01T00:00:00Z',
    topic: [sym('provider_status_changed')],
    value: nativeToScVal({ status: 1 }),
    ...overrides,
  };
}

afterEach(async () => {
  await prisma.failedEvent.deleteMany();
});

describe('failed event helpers', () => {
  it('serialises a raw event without topics and keeps string errors short', async () => {
    const raw = rawEvent({ topic: undefined, value: 'AAAA' });
    const serialised = serializeRaw(raw as never);
    expect(JSON.parse(serialised)).toMatchObject({ id: 'evt-1', topic: [], value: 'AAAA' });

    await recordFailure(
      prisma,
      raw as never,
      { id: 'evt-1', name: 'provider_status_changed', ledger: 101 } as never,
      'plain failure',
    );
    const row = await prisma.failedEvent.findUniqueOrThrow({ where: { id: 'evt-1' } });
    expect(row.error).toBe('plain failure');
  });

  it('does not show missing or resolved failures, and shows unresolved ones', async () => {
    expect(await showFailed('missing')).toBeNull();

    await prisma.failedEvent.create({
      data: {
        id: 'resolved',
        name: 'provider_status_changed',
        ledger: 1,
        raw: JSON.stringify(rawEvent()),
        error: 'boom',
        resolvedAt: new Date(),
        firstSeen: new Date(),
        lastSeen: new Date(),
      },
    });
    expect(await showFailed('resolved')).toBeNull();

    await prisma.failedEvent.create({
      data: {
        id: 'open',
        name: 'provider_status_changed',
        ledger: 1,
        raw: JSON.stringify(rawEvent()),
        error: 'boom',
        firstSeen: new Date(),
        lastSeen: new Date(),
      },
    });
    expect((await showFailed('open'))?.id).toBe('open');
  });

  it('marks an undecodable row as still failing on retry', async () => {
    await prisma.failedEvent.create({
      data: {
        id: 'undecodable',
        name: 'provider_status_changed',
        ledger: 1,
        raw: JSON.stringify(rawEvent({ topic: [] })),
        error: 'boom',
        firstSeen: new Date(),
        lastSeen: new Date(),
      },
    });
    expect(await retryFailed(async () => {})).toEqual({ retried: 1, recovered: 0, remaining: 1 });
    const row = await prisma.failedEvent.findUniqueOrThrow({ where: { id: 'undecodable' } });
    expect(row.error).toBe('event no longer decodes');
  });

  it('filters retries by id when one is given', async () => {
    expect(await retryFailed(async () => {}, 'missing-id')).toEqual({
      retried: 0,
      recovered: 0,
      remaining: 0,
    });
  });
});
