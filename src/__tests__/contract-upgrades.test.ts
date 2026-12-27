import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { Address, nativeToScVal, xdr } from '@stellar/stellar-sdk';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { prisma } from '../db.js';
import { env } from '../env.js';
import { registry } from '../lib/metrics-registry.js';
import { server } from '../stellar/client.js';
import { decodeEvent, TOPIC_FIELDS } from '../stellar/events.js';
import { serializeRaw } from '../stellar/failed.js';
import { Indexer, PROJECTED_EVENTS } from '../stellar/indexer.js';
import { collectEvents } from '../stellar/paging.js';
import { recordNewEventType, UPGRADE_EVENTS, wasmHashOf } from '../stellar/upgrades.js';

/**
 * #483 — a monitored contract upgraded in place must not cost the read model
 * the events its new code emits before this backend learns to read them.
 */

vi.mock('../stellar/paging.js', () => ({
  collectEvents: vi.fn(),
}));

const TX_HASH = 'c'.repeat(64);
const ATTESTER = 'GDUPJTF3PNSYJ73WWLNTYLG6UXN7HHBKCGFEEMDFMWKWGR3UMQT3JG45';
const WASM = 'ab'.repeat(32);

function sym(s: string): xdr.ScVal {
  return nativeToScVal(s, { type: 'symbol' });
}

function rawEvent(
  name: string,
  ledger: number,
  opts: { contractId?: string; data?: unknown; topics?: xdr.ScVal[] } = {},
) {
  return {
    id: `${name}-${ledger}`,
    contractId: opts.contractId ?? env.REGISTRY_CONTRACT_ID,
    txHash: TX_HASH,
    ledger,
    ledgerClosedAt: '2026-12-01T00:00:00Z',
    topic: [sym(name), ...(opts.topics ?? [])],
    value: nativeToScVal(opts.data ?? {}),
  };
}

function fakeLog() {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger & {
    info: ReturnType<typeof vi.fn>;
    warn: ReturnType<typeof vi.fn>;
  };
}

function stubEvents(events: ReturnType<typeof rawEvent>[], throughLedger: number): void {
  vi.mocked(collectEvents).mockResolvedValue({ events, throughLedger, hasMore: false } as never);
}

async function reset(): Promise<void> {
  await prisma.contractUpgrade.deleteMany();
  await prisma.unhandledEvent.deleteMany();
  await prisma.contractEvent.deleteMany();
  await prisma.failedEvent.deleteMany();
  await prisma.attester.deleteMany();
  await prisma.indexerState.upsert({
    where: { id: 1 },
    create: { id: 1, lastLedger: 100 },
    update: {
      lastLedger: 100,
      paused: false,
      leaseOwner: null,
      leaseExpiresAt: null,
      gap: false,
      gapOldestLedger: null,
      gapCursorLedger: null,
    },
  });
}

beforeEach(async () => {
  vi.mocked(collectEvents).mockReset();
  vi.spyOn(server, 'getHealth').mockResolvedValue({
    oldestLedger: 1,
    latestLedger: 1000,
  } as never);
  await reset();
});

afterEach(() => vi.restoreAllMocks());

afterAll(async () => {
  await reset();
  await prisma.$disconnect();
});

describe('detection', () => {
  it('holds an event with no handler and records the suspected upgrade', async () => {
    stubEvents(
      [
        rawEvent('clinic_rated', 101, { data: { stars: 5 } }),
        rawEvent('clinic_rated', 102, { data: { stars: 3 } }),
      ],
      102,
    );
    const log = fakeLog();

    await new Indexer(log).tick();

    // One upgrade per new name per contract, opened by the first event…
    const upgrades = await prisma.contractUpgrade.findMany();
    expect(upgrades).toHaveLength(1);
    expect(upgrades[0]).toMatchObject({
      id: 'clinic_rated-101',
      contractId: env.REGISTRY_CONTRACT_ID,
      contract: 'registry',
      kind: 'new_event_type',
      eventName: 'clinic_rated',
      ledger: 101,
      txHash: TX_HASH,
      status: 'pending',
      replayedEvents: 0,
    });

    // …and every event of that name held as raw XDR, ready to re-decode.
    const held = await prisma.unhandledEvent.findMany({ orderBy: { ledger: 'asc' } });
    expect(held.map((h) => h.id)).toEqual(['clinic_rated-101', 'clinic_rated-102']);
    expect(decodeEvent(JSON.parse(held[0]!.raw))?.fields).toEqual({ stars: 5n });

    // Holding is not failing: the cursor moved and nothing was dead-lettered.
    const state = await prisma.indexerState.findUniqueOrThrow({ where: { id: 1 } });
    expect(state.lastLedger).toBe(102);
    expect(await prisma.failedEvent.count()).toBe(0);

    const warned = log.warn.mock.calls.filter(
      ([ctx]) => (ctx as { event?: string }).event === 'clinic_rated',
    );
    expect(warned).toHaveLength(1);
    expect(warned[0]![0]).toMatchObject({ contract: 'registry', ledger: 101 });
  });

  it('records a contract announcing its own upgrade, with the new wasm hash', async () => {
    stubEvents(
      [
        rawEvent('upgraded', 101, {
          data: { new_wasm_hash: Buffer.from(WASM, 'hex') },
          contractId: env.VOUCHER_CONTRACT_ID,
        }),
      ],
      101,
    );
    const log = fakeLog();

    await new Indexer(log).tick();

    const upgrade = await prisma.contractUpgrade.findUniqueOrThrow({
      where: { id: 'upgraded-101' },
    });
    expect(upgrade).toMatchObject({
      contract: 'voucher',
      kind: 'upgrade_event',
      eventName: null,
      wasmHash: WASM,
      status: 'pending',
    });
    // An announced upgrade is understood; there is nothing to hold.
    expect(await prisma.unhandledEvent.count()).toBe(0);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'upgraded', contract: 'voucher' }),
      'contract upgrade detected',
    );
  });

  it('records nothing twice when the same range is replayed', async () => {
    const events = [
      rawEvent('upgraded', 101),
      rawEvent('clinic_rated', 102),
      rawEvent('clinic_rated', 103),
    ];
    stubEvents(events, 103);
    const indexer = new Indexer(fakeLog());
    await indexer.tick();

    // A crash before the commit, or a backfill, reads the range again.
    await prisma.indexerState.update({ where: { id: 1 }, data: { lastLedger: 100 } });
    await indexer.tick();

    expect(await prisma.contractUpgrade.count()).toBe(2);
    expect(await prisma.unhandledEvent.count()).toBe(2);
  });

  it('leaves events that are known but deliberately unprojected alone', async () => {
    stubEvents([rawEvent('initialized', 101), rawEvent('minter_changed', 102)], 102);

    await new Indexer(fakeLog()).tick();

    expect(await prisma.contractUpgrade.count()).toBe(0);
    expect(await prisma.unhandledEvent.count()).toBe(0);
  });
});

/**
 * Plays an older build: one that did not yet have a handler for `name`, so
 * it held the event instead of projecting it. The running build does have
 * one, which is the situation a deploy after an upgrade creates.
 */
async function holdAsOlderBuild(event: ReturnType<typeof rawEvent>): Promise<void> {
  const decoded = decodeEvent(event as never)!;
  await prisma.$transaction(async (tx) => {
    await tx.contractEvent.create({
      data: {
        id: decoded.id,
        contractId: decoded.contractId,
        contract: 'registry',
        name: decoded.name,
        ledger: decoded.ledger,
        txHash: decoded.txHash,
        closedAt: decoded.ledgerClosedAt,
        data: '{}',
      },
    });
    await recordNewEventType(tx, decoded, 'registry', event as never);
  });
}

describe('migration', () => {
  it('replays held events once the running build has a handler for them', async () => {
    await holdAsOlderBuild(
      rawEvent('attester_added', 101, { topics: [new Address(ATTESTER).toScVal()] }),
    );
    expect(await prisma.attester.count()).toBe(0);

    const result = await new Indexer(fakeLog()).migrateUpgrades();

    expect(result).toEqual({ migrated: 1, replayed: 1, pending: 0 });
    // The read model now has what the event said, read with the topic names
    // this build's decoder knows.
    const attester = await prisma.attester.findUniqueOrThrow({ where: { address: ATTESTER } });
    expect(attester).toMatchObject({ active: true });
    expect(attester.addedAt.toISOString()).toBe('2026-12-01T00:00:00.000Z');

    const upgrade = await prisma.contractUpgrade.findUniqueOrThrow({
      where: { id: 'attester_added-101' },
    });
    expect(upgrade).toMatchObject({ status: 'migrated', replayedEvents: 1 });
    expect(upgrade.migratedAt).not.toBeNull();
    const held = await prisma.unhandledEvent.findUniqueOrThrow({
      where: { id: 'attester_added-101' },
    });
    expect(held.replayedAt).not.toBeNull();

    // A second run has nothing left to do and changes nothing.
    expect(await new Indexer(fakeLog()).migrateUpgrades()).toEqual({
      migrated: 0,
      replayed: 0,
      pending: 0,
    });
  });

  it('runs on the first poll of a process, before the new range', async () => {
    await holdAsOlderBuild(
      rawEvent('attester_added', 101, { topics: [new Address(ATTESTER).toScVal()] }),
    );
    stubEvents([], 110);

    await new Indexer(fakeLog()).tick();

    expect(await prisma.attester.count()).toBe(1);
    expect(
      (await prisma.contractUpgrade.findUniqueOrThrow({ where: { id: 'attester_added-101' } }))
        .status,
    ).toBe('migrated');
  });

  it('keeps an upgrade pending while the build still cannot read its events', async () => {
    stubEvents([rawEvent('upgraded', 101), rawEvent('clinic_rated', 102)], 102);
    const log = fakeLog();
    const indexer = new Indexer(log);
    await indexer.tick();

    const result = await indexer.migrateUpgrades();

    expect(result).toEqual({ migrated: 0, replayed: 0, pending: 2 });
    expect(await prisma.unhandledEvent.count({ where: { replayedAt: null } })).toBe(1);
  });

  it('closes an announced upgrade once every new event type it brought is projected', async () => {
    stubEvents([rawEvent('upgraded', 100)], 100);
    await prisma.indexerState.update({ where: { id: 1 }, data: { lastLedger: 99 } });
    await new Indexer(fakeLog()).tick();
    await holdAsOlderBuild(
      rawEvent('attester_added', 101, { topics: [new Address(ATTESTER).toScVal()] }),
    );

    const result = await new Indexer(fakeLog()).migrateUpgrades();

    expect(result).toEqual({ migrated: 2, replayed: 1, pending: 0 });
    expect(
      (await prisma.contractUpgrade.findUniqueOrThrow({ where: { id: 'upgraded-100' } })).status,
    ).toBe('migrated');
  });

  it('stops at an event that will not project, without skipping past it', async () => {
    // The first held event has no attester topic, so its handler throws; the
    // second is fine but must wait, because it may depend on the first.
    await holdAsOlderBuild(rawEvent('attester_added', 101));
    await prisma.unhandledEvent.create({
      data: {
        id: 'attester_added-102',
        contractId: env.REGISTRY_CONTRACT_ID,
        name: 'attester_added',
        ledger: 102,
        raw: serializeRaw(
          rawEvent('attester_added', 102, { topics: [new Address(ATTESTER).toScVal()] }),
        ),
      },
    });
    const log = fakeLog();

    const result = await new Indexer(log).migrateUpgrades();

    expect(result).toEqual({ migrated: 0, replayed: 0, pending: 1 });
    expect(await prisma.attester.count()).toBe(0);
    expect(await prisma.unhandledEvent.count({ where: { replayedAt: null } })).toBe(2);
    expect(log.warn).toHaveBeenCalledWith(
      expect.objectContaining({ event: 'attester_added-101' }),
      'contract upgrade migration stopped at an event that would not project',
    );
  });

  it('reports pending upgrades on the metrics endpoint gauge', async () => {
    stubEvents([rawEvent('clinic_rated', 101)], 101);
    await new Indexer(fakeLog()).tick();

    const metrics = await registry.metrics();
    expect(metrics).toMatch(/^indexer_contract_upgrades_pending 1$/m);
  });
});

describe('handler inventory', () => {
  const indexerSource = readFileSync(
    path.resolve(fileURLToPath(import.meta.url), '../../stellar/indexer.ts'),
    'utf8',
  );
  const cases = [...indexerSource.matchAll(/^\s+case '([a-z_]+)':/gm)].map((m) => m[1]!);

  it('lists exactly the event names the projection switch handles', () => {
    // PROJECTED_EVENTS is what the migration asks; the switch is what runs.
    // A handler added to one and not the other would hold events forever or
    // replay them into the default branch.
    expect([...PROJECTED_EVENTS].sort()).toEqual([...new Set(cases)].sort());
  });

  it('projects every event the decoder has topic names for', () => {
    for (const name of Object.keys(TOPIC_FIELDS)) {
      expect(PROJECTED_EVENTS.has(name), name).toBe(true);
    }
  });

  it('never treats an upgrade announcement as an ordinary event', () => {
    for (const name of UPGRADE_EVENTS) expect(PROJECTED_EVENTS.has(name), name).toBe(false);
  });
});

describe('wasmHashOf', () => {
  it('reads the hash from the first field that holds bytes', () => {
    expect(wasmHashOf({ new_wasm_hash: Buffer.from(WASM, 'hex') })).toBe(WASM);
    expect(wasmHashOf({ wasm_hash: new Uint8Array([1, 2]) })).toBe('0102');
    expect(wasmHashOf({ hash: WASM })).toBe(WASM);
  });

  it('is null when the event carries no hash', () => {
    expect(wasmHashOf({})).toBeNull();
    expect(wasmHashOf({ new_wasm_hash: null, wasm_hash: 7 })).toBeNull();
  });
});
