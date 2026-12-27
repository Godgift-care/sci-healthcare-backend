import type { Prisma, PrismaClient } from '@prisma/client';

import { prisma as defaultPrisma } from '../db.js';
import { env, MAX_EVENT_RETENTION_DAYS } from '../env.js';

export type PurgeResult = {
  deletedWebhooks: number;
  deletedFailedEvents: number;
  deletedDeadLetters: number;
  cutoff: Date;
};

export type PurgeOptions = {
  retentionDays?: number;
  now?: Date;
  client?: PrismaClient | Prisma.TransactionClient;
};

/**
 * Purges operational rows older than `retentionDays`:
 * 1. WebhookDelivery rows with `deliveredAt` older than the cutoff.
 * 2. FailedEvent rows with `resolvedAt` older than the cutoff.
 *
 * Unresolved failed events (`resolvedAt == null`) and pending webhook deliveries
 * (`deliveredAt == null`) are never deleted by this cleanup, so actionable
 * failures remain visible to operators until resolved.
 */
export async function purgeExpiredOperationalData(opts: PurgeOptions = {}): Promise<PurgeResult> {
  const retentionDays =
    opts.retentionDays ?? (process.env.RETENTION_DAYS ? Number(process.env.RETENTION_DAYS) : 30);
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - retentionDays * 24 * 60 * 60 * 1000);
  const client = opts.client ?? defaultPrisma;

  const [webhooks, failedEvents, deadLetters] = await Promise.all([
    client.webhookDelivery.deleteMany({
      where: {
        deliveredAt: {
          not: null,
          lt: cutoff,
        },
      },
    }),
    client.failedEvent.deleteMany({
      where: {
        resolvedAt: {
          not: null,
          lt: cutoff,
        },
      },
    }),
    client.deadLetterEvent.deleteMany({
      where: {
        resolvedAt: {
          not: null,
          lt: cutoff,
        },
      },
    }),
  ]);

  return {
    deletedWebhooks: webhooks.count,
    deletedFailedEvents: failedEvents.count,
    deletedDeadLetters: deadLetters.count,
    cutoff,
  };
}

/** Voucher statuses after which no further events can arrive for the voucher. */
export const FINAL_VOUCHER_STATUSES = ['Settled', 'Refunded'] as const;

/** Rows examined and deleted per round trip, so no single statement is unbounded. */
export const EVENT_PRUNE_BATCH_SIZE = 500;

export type ArchiveEventsResult = {
  enabled: boolean;
  /** Rows newly inserted into the archive in this run. */
  archived: number;
  /** Hot rows removed once their archive copy was confirmed. */
  deleted: number;
  batches: number;
  cutoff: Date | null;
};

export type ArchiveEventsOptions = {
  /** Defaults to `EVENT_RETENTION_DAYS`. 0, negative or NaN disables archiving. */
  retentionDays?: number;
  now?: Date;
  batchSize?: number;
  client?: PrismaClient | Prisma.TransactionClient;
};

export type PruneEventsResult = {
  enabled: boolean;
  deleted: number;
  batches: number;
  cutoff: Date | null;
};

export type PruneEventsOptions = ArchiveEventsOptions;

/** Resolves a configured retention window, rejecting invalid positive values. */
function retentionDaysOf(value: number): number | null {
  if (!Number.isFinite(value) || value <= 0) return null;
  if (!Number.isInteger(value) || value > MAX_EVENT_RETENTION_DAYS) {
    throw new RangeError(
      `EVENT_RETENTION_DAYS must be an integer between 0 and ${MAX_EVENT_RETENTION_DAYS}`,
    );
  }
  return value;
}

/** Runs `fn` in a transaction on a standalone client, or on an existing one. */
async function inTransaction<T>(
  client: PrismaClient | Prisma.TransactionClient,
  fn: (tx: Prisma.TransactionClient) => Promise<T>,
): Promise<T> {
  if ('$transaction' in client && typeof client.$transaction === 'function') {
    return client.$transaction(fn, { timeout: 30_000 });
  }
  return fn(client);
}

/**
 * Archives expired `ContractEvent` rows into `ContractEventArchive` and
 * deletes them from the hot log (#275, #457). Off unless
 * `EVENT_RETENTION_DAYS` is a positive integer: with the default it returns
 * without touching either table.
 *
 * Only events whose `closedAt` is strictly older than the cutoff are
 * candidates, and of those only:
 * - events of vouchers in a final status (`Settled`, `Refunded`), and
 * - events that belong to no voucher (`voucherId` null).
 *
 * Events of open vouchers, and of vouchers this database has no row for, are
 * never moved, so per-voucher history stays intact until the voucher is final.
 * Work is done in batches of `batchSize`: each pass reads one page of
 * candidates (keyset-paged by id, so rows that are kept are not re-read),
 * resolves which vouchers are final, and then copies and deletes the page
 * inside one transaction. Copy and delete being atomic means a failure at
 * either step rolls both back — no event is lost to a partial run. Rows
 * already present in the archive are not re-inserted, so repeating a run
 * after an interruption is idempotent.
 */
export async function archiveContractEvents(
  opts: ArchiveEventsOptions = {},
): Promise<ArchiveEventsResult> {
  const days = retentionDaysOf(opts.retentionDays ?? env.EVENT_RETENTION_DAYS);
  if (days === null) {
    return { enabled: false, archived: 0, deleted: 0, batches: 0, cutoff: null };
  }
  const batchSize = Math.max(1, Math.floor(opts.batchSize ?? env.EVENT_PRUNE_BATCH_SIZE));
  const now = opts.now ?? new Date();
  const cutoff = new Date(now.getTime() - days * 24 * 60 * 60 * 1000);
  const client = opts.client ?? defaultPrisma;

  let archived = 0;
  let deleted = 0;
  let batches = 0;
  let after: string | undefined;
  for (;;) {
    const page = await client.contractEvent.findMany({
      where: { closedAt: { lt: cutoff }, ...(after !== undefined ? { id: { gt: after } } : {}) },
      orderBy: { id: 'asc' },
      take: batchSize,
    });
    if (page.length === 0) break;
    after = page[page.length - 1]!.id;
    batches += 1;

    const voucherIds = [...new Set(page.flatMap((e) => (e.voucherId ? [e.voucherId] : [])))];
    const final = new Set(
      voucherIds.length === 0
        ? []
        : (
            await client.voucher.findMany({
              where: { id: { in: voucherIds }, status: { in: [...FINAL_VOUCHER_STATUSES] } },
              select: { id: true },
            })
          ).map((v) => v.id),
    );
    const eligible = page.filter((e) => e.voucherId === null || final.has(e.voucherId));
    const ids = eligible.map((e) => e.id);
    if (ids.length > 0) {
      const step = await inTransaction(client, async (tx) => {
        const existing = new Set(
          (
            await tx.contractEventArchive.findMany({
              where: { id: { in: ids } },
              select: { id: true },
            })
          ).map((row) => row.id),
        );
        const missing = eligible.filter((e) => !existing.has(e.id));
        if (missing.length > 0) {
          await tx.contractEventArchive.createMany({
            data: missing.map((e) => ({
              id: e.id,
              contractId: e.contractId,
              contract: e.contract,
              name: e.name,
              ledger: e.ledger,
              txHash: e.txHash,
              closedAt: e.closedAt,
              voucherId: e.voucherId,
              data: e.data,
            })),
          });
        }
        const removed = (await tx.contractEvent.deleteMany({ where: { id: { in: ids } } })).count;
        return { copied: missing.length, deleted: removed };
      });
      archived += step.copied;
      deleted += step.deleted;
    }
    if (page.length < batchSize) break;
  }
  return { enabled: true, archived, deleted, batches, cutoff };
}

/** Backwards-compatible name for `archiveContractEvents` (#275). */
export async function pruneContractEvents(
  opts: PruneEventsOptions = {},
): Promise<PruneEventsResult> {
  const result = await archiveContractEvents(opts);
  return {
    enabled: result.enabled,
    deleted: result.deleted,
    batches: result.batches,
    cutoff: result.cutoff,
  };
}
