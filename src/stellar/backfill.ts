import type { PrismaClient } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

import { decodeEvent, type DecodedEvent } from './events.js';
import { recordFailure } from './failed.js';
import { collectEvents, type EventSource } from './paging.js';
import type { Db } from './handlers/types.js';

/** A contiguous range of ledgers that still needs to be indexed. */
export type BackfillRange = { fromLedger: number; toLedger: number };

/** Stop retrying an automatic backfill after this many failed attempts. */
export const BACKFILL_MAX_ATTEMPTS = 5;

/** The subset of the Prisma client the backfill runner touches. */
export type BackfillDb = Pick<
  PrismaClient,
  'backfillJob' | 'indexerState' | 'failedEvent' | '$transaction'
>;

export type EnqueueBackfillResult = {
  job: Awaited<ReturnType<PrismaClient['backfillJob']['create']>>;
  created: boolean;
};

/**
 * Finds the ledger range the cursor has skipped (#442).
 *
 * A persisted retention gap is authoritative: the cursor is older than the
 * oldest event the RPC still serves, so those ledgers must come from an
 * archive. Even before the gap flag is persisted, the same condition is
 * derived from the cursor and the RPC's oldest ledger, so the backfill job is
 * queued in the cycle that discovers it rather than a cycle later.
 */
export function detectMissingLedgerRanges(
  state: {
    lastLedger: number;
    gap: boolean;
    gapCursorLedger: number | null;
    gapOldestLedger: number | null;
  } | null,
  oldestLedger: number,
): BackfillRange[] {
  if (!state) return [];
  const fromLedger =
    state.gap && state.gapCursorLedger !== null ? state.gapCursorLedger + 1 : state.lastLedger + 1;
  const toLedger =
    state.gap && state.gapOldestLedger !== null ? state.gapOldestLedger - 1 : oldestLedger - 1;
  if (fromLedger > toLedger) return [];
  return [{ fromLedger, toLedger }];
}

/**
 * Queues a backfill for `range`, merging it into an overlapping pending job.
 *
 * Idempotent by range: polling the same gap every cycle must not create one
 * row per cycle, and a wider gap discovered later extends the queued job.
 */
export async function enqueueBackfillJob(
  db: BackfillDb,
  range: BackfillRange,
  reason = 'retention_gap',
): Promise<EnqueueBackfillResult> {
  const existing = await db.backfillJob.findFirst({
    where: {
      status: { in: ['pending', 'running'] },
      // Adjacent ranges are merged too, so extending a gap by one ledger on
      // the next cycle does not leave two jobs covering one continuous range.
      fromLedger: { lte: range.toLedger + 1 },
      toLedger: { gte: range.fromLedger - 1 },
    },
    orderBy: { id: 'asc' },
  });
  if (existing) {
    const merged =
      existing.fromLedger <= range.fromLedger && existing.toLedger >= range.toLedger
        ? existing
        : await db.backfillJob.update({
            where: { id: existing.id },
            data: {
              fromLedger: Math.min(existing.fromLedger, range.fromLedger),
              toLedger: Math.max(existing.toLedger, range.toLedger),
            },
          });
    return { job: merged, created: false };
  }
  const job = await db.backfillJob.create({
    data: {
      fromLedger: range.fromLedger,
      toLedger: range.toLedger,
      reason,
      status: 'pending',
    },
  });
  return { job, created: true };
}

export type BackfillRangeOptions = {
  db: BackfillDb;
  source: EventSource;
  contractIds: readonly string[];
  applyEvent: (event: DecodedEvent) => Promise<void>;
  log?: FastifyBaseLogger;
  pageSize?: number;
  maxPages?: number;
};

/**
 * Reads one ledger range from `source` and applies every event idempotently.
 * A failing event is recorded in `FailedEvent` (like the live poll) so one bad
 * payload never stops the backfill from covering the rest of the range.
 */
export async function backfillRange(
  range: BackfillRange,
  opts: BackfillRangeOptions,
): Promise<{ applied: number; skipped: number }> {
  let startLedger = range.fromLedger;
  let applied = 0;
  let skipped = 0;
  let lastProgress = startLedger - 1;

  while (startLedger <= range.toLedger) {
    if (startLedger <= lastProgress) {
      throw new Error(
        `backfill made no progress at ledger ${startLedger} for range ${range.fromLedger}..${range.toLedger}`,
      );
    }
    const { events, throughLedger, hasMore } = await collectEvents(opts.source, {
      startLedger,
      contractIds: opts.contractIds,
      ...(opts.pageSize !== undefined ? { pageSize: opts.pageSize } : {}),
      ...(opts.maxPages !== undefined ? { maxPages: opts.maxPages } : {}),
    });

    for (const raw of events) {
      if (raw.ledger > range.toLedger) break;
      const decoded = decodeEvent(raw as never);
      if (!decoded) continue;
      try {
        await opts.applyEvent(decoded);
        applied += 1;
      } catch (err) {
        await recordFailure(opts.db as unknown as Db, raw as never, decoded, err);
        skipped += 1;
        opts.log?.warn(
          { err, event: decoded.name, ledger: decoded.ledger },
          'backfill: event skipped',
        );
      }
    }

    const coveredThrough = Math.min(throughLedger, range.toLedger);
    lastProgress = Math.max(lastProgress, coveredThrough);
    if (!hasMore || throughLedger >= range.toLedger || coveredThrough >= range.toLedger) {
      break;
    }
    startLedger = coveredThrough + 1;
  }

  return { applied, skipped };
}

export type RunBackfillOptions = BackfillRangeOptions & {
  /** How many pending jobs to process in this pass. */
  maxJobs?: number;
};

export type RunBackfillResult = { completed: number; failed: number };

/**
 * Drains pending `BackfillJob` rows. The lease holder calls this after a poll;
 * a completed job advances the cursor only when it continues from it, and
 * clears the retention gap once the cursor reaches the archived boundary.
 */
export async function runBackfillJobs(opts: RunBackfillOptions): Promise<RunBackfillResult> {
  const jobs = await opts.db.backfillJob.findMany({
    where: { status: 'pending' },
    orderBy: [{ fromLedger: 'asc' }, { id: 'asc' }],
    take: opts.maxJobs ?? 1,
  });
  let completed = 0;
  let failed = 0;

  for (const queued of jobs) {
    const job = await opts.db.backfillJob.update({
      where: { id: queued.id },
      data: { status: 'running', attempts: { increment: 1 }, lastError: null },
    });
    try {
      const result = await backfillRange(
        { fromLedger: job.fromLedger, toLedger: job.toLedger },
        opts,
      );
      await opts.db.$transaction(async (tx) => {
        const state = await tx.indexerState.findUnique({ where: { id: 1 } });
        if (state && job.fromLedger <= state.lastLedger + 1) {
          const nextLedger = Math.max(state.lastLedger, job.toLedger);
          const clearsGap =
            state.gap &&
            (state.gapOldestLedger === null || nextLedger >= state.gapOldestLedger - 1);
          await tx.indexerState.update({
            where: { id: 1 },
            data: {
              lastLedger: nextLedger,
              ...(clearsGap ? { gap: false, gapOldestLedger: null, gapCursorLedger: null } : {}),
            },
          });
        }
        await tx.backfillJob.update({
          where: { id: job.id },
          data: { status: 'completed', completedAt: new Date(), lastError: null },
        });
      });
      completed += 1;
      opts.log?.info(
        {
          jobId: job.id,
          fromLedger: job.fromLedger,
          toLedger: job.toLedger,
          applied: result.applied,
          skipped: result.skipped,
        },
        'backfill job completed',
      );
    } catch (err) {
      failed += 1;
      const message = (err instanceof Error ? err.message : String(err)).slice(0, 2000);
      const exhausted = job.attempts >= BACKFILL_MAX_ATTEMPTS;
      await opts.db.backfillJob.update({
        where: { id: job.id },
        data: {
          status: exhausted ? 'failed' : 'pending',
          lastError: message,
        },
      });
      opts.log?.warn(
        { err, jobId: job.id, fromLedger: job.fromLedger, toLedger: job.toLedger, exhausted },
        'backfill job failed',
      );
    }
  }

  return { completed, failed };
}
