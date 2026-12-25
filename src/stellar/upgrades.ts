import type { Prisma } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

import { prisma } from '../db.js';
import { asHex, decodeEvent, type DecodedEvent } from './events.js';
import { serializeRaw } from './failed.js';

/**
 * Contract upgrade detection and the read-model migration it triggers (#483).
 *
 * A Soroban contract upgrades in place: `update_current_contract_wasm` swaps
 * the code behind an unchanged contract id. Nothing about the indexer's
 * filter changes, so the first it hears of an upgrade is the new code's
 * events. Those are either understood (an upgrade that kept the interface),
 * or they carry a name this build has never seen, and until now such an
 * event was logged once and dropped. That drop is the problem: by the time a
 * build with the new handler ships, the events it needed are behind the
 * cursor, and a full replay from the deploy ledger is the only way back.
 *
 * So an upgrade is detected two ways and recorded as a `ContractUpgrade`:
 *
 * - `upgrade_event`: the contract announces its own upgrade with one of
 *   `UPGRADE_EVENTS`, optionally carrying the new wasm hash.
 * - `new_event_type`: an event name with no handler arrives from a monitored
 *   contract. Its raw XDR is held in `UnhandledEvent`.
 *
 * The migration is the other half. On the first cycle of every process (so
 * on every deploy), each pending `new_event_type` whose name the running
 * build now handles has its held events replayed, oldest first, through the
 * ordinary handlers. That is the read-model schema migration for the
 * upgrade: the new tables or columns arrive with the deploy's Prisma
 * migration, and this fills them from the events that arrived before the
 * code to read them did. Rows the build still cannot handle stay pending, and
 * `indexer_contract_upgrades_pending` keeps saying so.
 */

type Db = Prisma.TransactionClient;
type RawEvent = Parameters<typeof decodeEvent>[0];

/**
 * Event names a contract emits to announce its own upgrade. `upgraded` and
 * `contract_upgraded` are the conventional contract-level names;
 * `executable_update` is the name Soroban gives the host's own record of a
 * code swap, recognised here in case an RPC ever returns it on the contract
 * event filter.
 */
export const UPGRADE_EVENTS: ReadonlySet<string> = new Set([
  'upgraded',
  'contract_upgraded',
  'executable_update',
]);

/** Field names an upgrade event might carry its new wasm hash under. */
const WASM_HASH_FIELDS = ['new_wasm_hash', 'wasm_hash', 'new_executable', 'hash'] as const;

/** The new code's wasm hash, as hex, when the upgrade event carries one. */
export function wasmHashOf(fields: Record<string, unknown>): string | null {
  for (const name of WASM_HASH_FIELDS) {
    const value = fields[name];
    if (value === undefined || value === null) continue;
    try {
      return asHex(value);
    } catch {
      // A field of that name that is not bytes is not a hash; keep looking.
    }
  }
  return null;
}

/**
 * Records a contract's announcement of its own upgrade. Idempotent on the
 * event id, so a replayed range does not record the same upgrade twice.
 * Returns true when this call is the one that recorded it.
 */
export async function recordUpgradeEvent(
  db: Db,
  e: DecodedEvent,
  contract: string,
): Promise<boolean> {
  const existing = await db.contractUpgrade.findUnique({ where: { id: e.id } });
  if (existing) return false;
  await db.contractUpgrade.create({
    data: {
      id: e.id,
      contractId: e.contractId,
      contract,
      kind: 'upgrade_event',
      wasmHash: wasmHashOf(e.fields),
      ledger: e.ledger,
      txHash: e.txHash,
    },
  });
  return true;
}

/**
 * Records an event whose name this build has no handler for.
 *
 * The event itself is held (when its raw form is available, which it is on
 * the polling path) so the migration can replay it later. One
 * `ContractUpgrade` row stands for each new name per contract, opened by the
 * first such event; later ones only add to what is held. Returns true when
 * this call opened that row.
 */
export async function recordNewEventType(
  db: Db,
  e: DecodedEvent,
  contract: string,
  raw?: RawEvent,
): Promise<boolean> {
  if (raw) {
    await db.unhandledEvent.upsert({
      where: { id: e.id },
      create: {
        id: e.id,
        contractId: e.contractId,
        name: e.name,
        ledger: e.ledger,
        raw: serializeRaw(raw),
      },
      update: {},
    });
  }

  const open = await db.contractUpgrade.findFirst({
    where: { contractId: e.contractId, eventName: e.name, kind: 'new_event_type' },
    select: { id: true, status: true },
  });
  if (open) {
    // Already migrated once, and the same name is still arriving without a
    // handler: a rollback to an older build. Reopen it so the gauge says so.
    if (open.status !== 'pending') {
      await db.contractUpgrade.update({
        where: { id: open.id },
        data: { status: 'pending', migratedAt: null },
      });
    }
    return false;
  }

  await db.contractUpgrade.create({
    data: {
      id: e.id,
      contractId: e.contractId,
      contract,
      kind: 'new_event_type',
      eventName: e.name,
      ledger: e.ledger,
      txHash: e.txHash,
    },
  });
  return true;
}

export type UpgradeMigrationOptions = {
  /** Whether the running build has a handler for an event name. */
  handles: (name: string) => boolean;
  /** Projects one event into the read model, in its own transaction. */
  apply: (e: DecodedEvent) => Promise<void>;
  log: Pick<FastifyBaseLogger, 'info' | 'warn'>;
};

export type UpgradeMigrationResult = {
  /** Upgrades marked migrated by this run. */
  migrated: number;
  /** Held events replayed by this run. */
  replayed: number;
  /** Upgrades still pending afterwards. */
  pending: number;
};

/**
 * Replays held events for every pending upgrade the running build can now
 * handle, and closes the upgrades that are fully caught up.
 *
 * Events replay in ledger order, and a failure stops that upgrade's replay
 * where it is rather than skipping ahead: a later event about the same
 * record may depend on the earlier one. The failed event stays held, the
 * upgrade stays pending, and the next process start tries again. Safe to run
 * repeatedly; handlers are idempotent and replayed events are stamped.
 *
 * An `upgrade_event` row has nothing to replay of its own. It closes once no
 * new event type from the same contract is pending, which is the honest
 * meaning of "migrated": the read model understands everything the upgraded
 * contract has emitted so far.
 */
export async function migrateContractUpgrades(
  opts: UpgradeMigrationOptions,
): Promise<UpgradeMigrationResult> {
  const pending = await prisma.contractUpgrade.findMany({
    where: { status: 'pending' },
    orderBy: [{ ledger: 'asc' }, { id: 'asc' }],
  });

  let migrated = 0;
  let replayed = 0;

  for (const upgrade of pending) {
    if (upgrade.kind !== 'new_event_type' || upgrade.eventName === null) continue;
    if (!opts.handles(upgrade.eventName)) continue;

    const held = await prisma.unhandledEvent.findMany({
      where: { contractId: upgrade.contractId, name: upgrade.eventName, replayedAt: null },
      orderBy: [{ ledger: 'asc' }, { id: 'asc' }],
    });

    let count = 0;
    let stalled = false;
    for (const row of held) {
      try {
        const decoded = decodeEvent(JSON.parse(row.raw) as RawEvent);
        if (!decoded) throw new Error('held event no longer decodes');
        await opts.apply(decoded);
        await prisma.unhandledEvent.update({
          where: { id: row.id },
          data: { replayedAt: new Date() },
        });
        count += 1;
      } catch (err) {
        opts.log.warn(
          { err, upgrade: upgrade.id, event: row.id, name: row.name, ledger: row.ledger },
          'contract upgrade migration stopped at an event that would not project',
        );
        stalled = true;
        break;
      }
    }

    replayed += count;
    if (stalled) {
      if (count > 0) {
        await prisma.contractUpgrade.update({
          where: { id: upgrade.id },
          data: { replayedEvents: { increment: count } },
        });
      }
      continue;
    }

    await prisma.contractUpgrade.update({
      where: { id: upgrade.id },
      data: { status: 'migrated', migratedAt: new Date(), replayedEvents: { increment: count } },
    });
    migrated += 1;
    opts.log.info(
      {
        upgrade: upgrade.id,
        contract: upgrade.contract,
        eventName: upgrade.eventName,
        replayed: count,
      },
      'contract upgrade migrated: held events replayed through the new handler',
    );
  }

  // Announced upgrades close once nothing new from that contract is pending.
  const stillPending = await prisma.contractUpgrade.findMany({
    where: { status: 'pending', kind: 'new_event_type' },
    select: { contractId: true },
  });
  const blocked = new Set(stillPending.map((row) => row.contractId));
  for (const upgrade of pending) {
    if (upgrade.kind !== 'upgrade_event' || blocked.has(upgrade.contractId)) continue;
    await prisma.contractUpgrade.update({
      where: { id: upgrade.id },
      data: { status: 'migrated', migratedAt: new Date() },
    });
    migrated += 1;
    opts.log.info(
      { upgrade: upgrade.id, contract: upgrade.contract, wasmHash: upgrade.wasmHash },
      'contract upgrade migrated: every event type it emits is projected',
    );
  }

  const left = await prisma.contractUpgrade.count({ where: { status: 'pending' } });
  return { migrated, replayed, pending: left };
}
