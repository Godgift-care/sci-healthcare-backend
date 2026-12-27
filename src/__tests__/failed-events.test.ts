import { nativeToScVal } from '@stellar/stellar-sdk';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { decodeEvent, type DecodedEvent } from '../stellar/events.js';
import {
  listFailed,
  recordFailure,
  retryFailed,
  serializeRaw,
  showFailed,
} from '../stellar/failed.js';

function sym(value: string) {
  return nativeToScVal(value, { type: 'symbol' });
}

const RAW = {
  id: 'failed-1',
  contractId: 'CCONTRACT',
  txHash: 'ab'.repeat(32),
  ledger: 77,
  ledgerClosedAt: '2026-12-22T00:00:00Z',
  topic: [sym('provider_registered')],
  value: nativeToScVal({ name: 'Clinic' }),
};

const DECODED: DecodedEvent = {
  id: 'failed-1',
  name: 'provider_registered',
  contractId: 'CCONTRACT',
  txHash: 'ab'.repeat(32),
  ledger: 77,
  ledgerClosedAt: new Date('2026-12-22T00:00:00Z'),
  fields: { provider: undefined, name: 'Clinic' },
};

beforeEach(async () => {
  await prisma.failedEvent.deleteMany();
});

afterAll(async () => {
  await prisma.failedEvent.deleteMany();
  await prisma.$disconnect();
});

describe('failed event helpers', () => {
  it('serializes parsed ScVals and plain base64 values', () => {
    const encoded = JSON.parse(serializeRaw(RAW));
    expect(encoded).toMatchObject({
      id: 'failed-1',
      contractId: 'CCONTRACT',
      txHash: 'ab'.repeat(32),
      ledger: 77,
    });
    expect(encoded.topic).toHaveLength(1);
    expect(typeof encoded.topic[0]).toBe('string');
    expect(typeof encoded.value).toBe('string');

    const base64Raw = {
      id: 'failed-2',
      contractId: 'CCONTRACT',
      txHash: 42,
      ledger: 78,
      ledgerClosedAt: '2026-12-22T00:00:00Z',
      topic: undefined,
      value: 'AAAA',
    };
    const base64Encoded = JSON.parse(serializeRaw(base64Raw as never));
    expect(base64Encoded).toMatchObject({ id: 'failed-2', topic: [], value: 'AAAA' });
    expect(base64Encoded.txHash).toBeUndefined();
  });

  it('records failures idempotently and lists/shows unresolved rows', async () => {
    await recordFailure(prisma, RAW as never, DECODED, new Error('boom'));
    await recordFailure(prisma, RAW as never, DECODED, 'plain string');
    expect(await prisma.failedEvent.count()).toBe(1);
    const row = await prisma.failedEvent.findUniqueOrThrow({ where: { id: 'failed-1' } });
    expect(row.attempts).toBe(2);
    expect(row.error).toBe('plain string');

    const listed = await listFailed();
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ id: 'failed-1', name: 'provider_registered', ledger: 77 });

    const shown = await showFailed('failed-1');
    expect(shown?.decoded?.name).toBe('provider_registered');
    expect(shown?.decoded?.fields).toEqual({ provider: undefined, name: 'Clinic' });
    expect(await showFailed('missing')).toBeNull();

    await prisma.failedEvent.update({
      where: { id: 'failed-1' },
      data: { resolvedAt: new Date() },
    });
    expect(await showFailed('failed-1')).toBeNull();
  });

  it('retries rows, resolving successes and bumping failures', async () => {
    const successRaw = serializeRaw(RAW as never);
    const nullDecodeRaw = JSON.stringify({
      ...JSON.parse(successRaw),
      topic: [nativeToScVal(42).toXDR('base64')],
    });
    const malformedRaw = 'not-json';

    await prisma.failedEvent.createMany({
      data: [
        {
          id: 'ok-1',
          name: 'provider_registered',
          ledger: 1,
          raw: successRaw,
          error: 'old',
          attempts: 1,
          firstSeen: new Date(),
          lastSeen: new Date(),
        },
        {
          id: 'bad-decode',
          name: 'unknown',
          ledger: 2,
          raw: nullDecodeRaw,
          error: 'old',
          attempts: 1,
          firstSeen: new Date(),
          lastSeen: new Date(),
        },
        {
          id: 'malformed',
          name: 'unknown',
          ledger: 3,
          raw: malformedRaw,
          error: 'old',
          attempts: 1,
          firstSeen: new Date(),
          lastSeen: new Date(),
        },
        {
          id: 'resolved',
          name: 'provider_registered',
          ledger: 4,
          raw: successRaw,
          error: 'old',
          attempts: 1,
          firstSeen: new Date(),
          lastSeen: new Date(),
          resolvedAt: new Date(),
        },
      ],
    });

    const apply = vi
      .fn<(event: DecodedEvent) => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('still failing'));

    const result = await retryFailed(apply);
    expect(result).toEqual({ retried: 3, recovered: 1, remaining: 2 });
    expect(await prisma.failedEvent.findUniqueOrThrow({ where: { id: 'ok-1' } })).toMatchObject({
      attempts: 1,
    });
    expect(
      (await prisma.failedEvent.findUniqueOrThrow({ where: { id: 'ok-1' } })).resolvedAt,
    ).not.toBeNull();
    expect(
      (await prisma.failedEvent.findUniqueOrThrow({ where: { id: 'bad-decode' } })).attempts,
    ).toBe(2);

    const byId = await retryFailed(async () => undefined, 'malformed');
    expect(byId).toEqual({ retried: 1, recovered: 0, remaining: 1 });
    // decode-only helper sanity: the stored success raw still decodes.
    expect(decodeEvent(JSON.parse(successRaw))?.name).toBe('provider_registered');
  });
});
