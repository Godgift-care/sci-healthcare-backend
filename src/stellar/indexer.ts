import type { Prisma } from '@prisma/client';
import type { FastifyBaseLogger } from 'fastify';

import { prisma } from '../db.js';
import {
  contractName,
  env,
  getAllDeployments,
  INDEXED_CONTRACTS,
  type DeploymentEntry,
} from '../env.js';
import { refreshDueProviderMetadata } from '../lib/provider-metadata.js';
import { bulkLoadRows } from '../lib/bulk-copy.js';
import { hasStreamListeners, publishVoucherSignals, type VoucherSignal } from '../lib/event-bus.js';
import {
  eventMetricLabels,
  eventsApplied,
  eventsSkipped,
  indexerReconcileDuration,
  indexerReconcileOpenMismatches,
  markIndexerSuccess,
  recordEventLatency,
  recordIndexerLag,
  recordIndexerPaused,
} from '../lib/metrics.js';
import { server, validateContractIds } from './client.js';
import { asId, decodeEvent, serialiseEventData, type DecodedEvent } from './events.js';
import { recordFailure } from './failed.js';
import { IndexerLease } from './lease.js';
import { collectEvents, type EventSource } from './paging.js';
import { detectMissingLedgerRanges, enqueueBackfillJob, runBackfillJobs } from './backfill.js';
import { createServer } from './rpc-pool.js';
import { DecodeWorkerPool } from './worker-pool.js';
import { withSpan } from '../tracing.js';
import {
  readVoucherFromChain,
  readVoucherOptionsFromChain,
  reconcile,
  type ReconcileOptions,
  type ReconcileResult,
  type VoucherOptionsReader,
  type VoucherReader,
} from './reconcile.js';
import { pruneContractEvents, purgeExpiredOperationalData } from '../lib/retention.js';
import {
  UPGRADE_EVENTS,
  migrateContractUpgrades,
  recordNewEventType,
  recordUpgradeEvent,
  type UpgradeMigrationResult,
} from './upgrades.js';
import { isDatabaseUnavailable } from '../lib/errors.js';
import { recordDeploymentDetected } from '../lib/operational-events.js';
import type { rpc } from '@stellar/stellar-sdk';
import {
  type Db,
  type PendingSignal,
  type VoucherHandlerContext,
  onAdminChanged,
  onAdminProposed,
  onAttesterAdded,
  onAttesterRemoved,
  onCapacityChanged,
  onDisputeResolved,
  onDripped,
  onMatchCreated,
  onMatchResolved,
  onProviderMetadataChanged,
  onProviderRegistered,
  onProviderStatus,
  onReceiptMinted,
  onServicePriceScheduled,
  onServiceRemoved,
  onServiceUpserted,
  onSponsorBudget,
  onSponsorRules,
  onVoucherAttested,
  onVoucherClaimed,
  onVoucherCreated,
  onVoucherDisputed,
  onVoucherRefunded,
  onVoucherSettled,
} from './handlers/index.js';

export type { PendingSignal };

/** One decoded event paired with the raw RPC payload, for backfill writes. */
export type EventBatchItem = { raw: unknown; decoded: DecodedEvent };

/**
 * Contract events that are known but deliberately not part of the read
 * model. Anything else reaching `applyEvent`'s default branch is a name this
 * backend has never seen, which is worth one warning per process: a silent
 * ignore would hide a contract upgrade that emits something new.
 */
const IGNORED_EVENTS = new Set(['initialized', 'minter_changed']);

/** Every label `contractLabelOf` can return. */
const CONTRACT_LABELS = ['registry', 'voucher', 'receipt', 'faucet', 'sponsor'] as const;
type ContractLabel = (typeof CONTRACT_LABELS)[number] | 'unknown';

/**
 * Every event name `project` has a handler for. The contract-upgrade
 * migration (#483) asks this to decide whether a held event can be replayed
 * yet, so a new `case` below must be listed here in the same change; a test
 * holds the two together.
 */
export const PROJECTED_EVENTS: ReadonlySet<string> = new Set([
  'provider_registered',
  'provider_status_changed',
  'provider_metadata_changed',
  'capacity_changed',
  'service_upserted',
  'service_price_scheduled',
  'service_removed',
  'admin_proposed',
  'admin_changed',
  'attester_added',
  'attester_removed',
  'dispute_resolved',
  'voucher_created',
  'voucher_claimed',
  'voucher_attested',
  'voucher_disputed',
  'voucher_settled',
  'voucher_refunded',
  'receipt_minted',
  'dripped',
  'budget_deposited',
  'budget_withdrawn',
  'rules_set',
  'match_created',
  'match_settled',
  'match_refunded',
]);

/** The shape of one RPC event as the poll loop receives it. */
type RawEvent = Parameters<typeof decodeEvent>[0];

/**
 * The voucher an event is about, if any. Events without a `voucher_id`
 * (providers, services, governance, attesters) log with a null voucher so
 * the append-only history can still be stored for them.
 */
function voucherIdOf(fields: Record<string, unknown>): string | null {
  const id = fields.voucher_id;
  if (id === undefined || id === null) return null;
  try {
    return asId(id);
  } catch {
    return null;
  }
}

/**
 * Polls Soroban RPC for contract events and projects them into the read
 * model.
 *
 * Design notes:
 *
 * - The database is a projection, never a source of truth. Deleting it and
 *   replaying from the deploy ledger reproduces it exactly.
 * - Cursor progress is committed only after a batch is applied, so a crash
 *   mid-batch replays rather than skips. Handlers are written to be
 *   idempotent (upserts keyed by on-chain id) so replay is safe.
 * - Soroban RPC retains only a rolling window of ledgers (roughly 7 days on
 *   testnet). An indexer that falls further behind than the window cannot
 *   catch up, which is surfaced loudly rather than silently skipped.
 */
/**
 * How long to wait before the next poll.
 *
 * A cycle that exhausted its page budget still has events to read, so it
 * runs again immediately rather than waiting out the poll interval. Once
 * caught up, the normal interval resumes.
 */
export function nextPollDelay(hasMore: boolean, pollMs: number): number {
  return hasMore ? 0 : pollMs;
}

/** Fraction of the delay added as jitter, so retries do not synchronise. */
export const BACKOFF_JITTER = 0.25;

/** Guards `2 ** exponent` against overflowing to Infinity on a long outage. */
const MAX_EXPONENT = 30;

/**
 * How long to wait after `failures` consecutive failed cycles.
 *
 * Retrying a struggling RPC every poll interval adds load exactly where it
 * hurts and fills the log with the same error, so each failure doubles the
 * wait up to `maxMs`. Jitter keeps several instances (or several services
 * sharing one public endpoint) from retrying in lockstep.
 *
 * The result is always in `[delay, min(maxMs, delay * (1 + BACKOFF_JITTER))]`
 * where `delay = min(maxMs, baseMs * 2 ** (failures - 1))`, and is never
 * above `maxMs`. Zero failures means no backoff: the caller's normal poll
 * interval applies.
 */
export function nextDelay(
  failures: number,
  baseMs: number = env.INDEXER_POLL_MS,
  maxMs: number = env.INDEXER_BACKOFF_MAX_MS,
  random: () => number = Math.random,
): number {
  if (failures <= 0) return baseMs;
  const exponent = Math.min(failures - 1, MAX_EXPONENT);
  const delay = Math.min(maxMs, baseMs * 2 ** exponent);
  return Math.min(maxMs, Math.round(delay * (1 + random() * BACKOFF_JITTER)));
}

/**
 * How long `stop()` waits for the cycle already in flight.
 *
 * A cycle is a single transaction committed together with the cursor, so
 * the right move on SIGTERM is to let it finish rather than roll it back.
 * It is still bounded: a wedged RPC call or a locked database must not hold
 * a deploy open indefinitely.
 */
class CycleTimeoutError extends Error {
  constructor(readonly timeoutMs: number) {
    super(`indexer cycle did not finish within ${timeoutMs}ms`);
    this.name = 'CycleTimeoutError';
  }
}

function withTimeout(promise: Promise<void>, ms: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new CycleTimeoutError(ms)), ms);
    // Do not keep the event loop alive for a timer nobody is waiting on once
    // the cycle settles.
    timer.unref();
    promise.then(
      () => {
        clearTimeout(timer);
        resolve();
      },
      (err: unknown) => {
        clearTimeout(timer);
        reject(err instanceof Error ? err : new Error(String(err)));
      },
    );
  });
}

/**
 * How often the lease holder looks for provider metadata that is due (#159).
 *
 * The due-check is one indexed query over the provider table; running it on
 * every poll would be waste, and waiting a full day would delay a clinic's
 * fresh URI by up to 24 hours. Five minutes bounds both.
 */
const METADATA_CHECK_INTERVAL_MS = 5 * 60_000;

export type IndexerOptions = {
  /** Overridable for tests; defaults to a lease over this database. */
  lease?: IndexerLease;
  /**
   * How long `stop()` waits for an in-flight cycle. Defaults to
   * `SHUTDOWN_TIMEOUT_MS`; tests set it small so they need not wait for the
   * production bound.
   */
  shutdownTimeoutMs?: number;
  /** Chain reader used to repair a voucher whose creation event was missed. */
  voucherReader?: VoucherReader;
  /** Chain reader used to resolve whether a claim carried a presence proof (#318). */
  optionsReader?: VoucherOptionsReader;
  /** Optional RPC server interface (for fake RPC testing or custom RPC endpoints). */
  rpcServer?: Pick<rpc.Server, 'getEvents' | 'getLatestLedger' | 'getHealth'>;
  /** Batch page size passed to collectEvents. */
  pageSize?: number;
  /** Database client; defaults to the shared client and used per network schemas. */
  db?: typeof prisma;
  /** Archive RPC used to fill detected gaps; defaults to INDEXER_ARCHIVE_RPC_URL. */
  backfillSource?: EventSource;
  /** Set false to queue gap jobs without processing them. */
  autoBackfill?: boolean;
  /** Label for logs and per-network metrics; defaults to STELLAR_NETWORK. */
  network?: string;
  /** Contract ids this indexer subscribes to; defaults to the env contracts. */
  contracts?: readonly string[];
  /** Deployment rows this indexer tracks. */
  deployments?: DeploymentEntry[];
  /** Contract id -> contract family labels (registry/voucher/receipt/...). */
  contractNames?: Readonly<Record<string, string>>;
  faucetContractId?: string;
  sponsorContractId?: string;
  /** Initial cursor ledger when IndexerState is empty. */
  startLedger?: number;
  /** Poll interval in milliseconds for this network. */
  pollMs?: number;
  /** Disable metadata refresh in secondary network instances. */
  enableMetadataRefresh?: boolean;
  /** Interval for structured health log entries; defaults to INDEXER_HEALTH_INTERVAL_MS. */
  healthIntervalMs?: number;
  /** Interval for scheduled reconciliation; defaults to RECONCILE_INTERVAL_MS. */
  reconcileIntervalMs?: number;
  /** Reconciliation runner, overridable for tests. */
  reconciliationRunner?: (options: ReconcileOptions) => Promise<ReconcileResult>;
  /** Decode worker threads; defaults to `INDEXER_WORKERS` (1 disables the pool). */
  workers?: number;
};

/**
 * How far inside the RPC retention window the indexer resumes after accepting
 * a gap (about ten minutes of testnet ledgers), so the edge cannot overtake
 * the cursor before the first read.
 */
export const RETENTION_EDGE_MARGIN_LEDGERS = 120;

export class Indexer {
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private stopped = false;
  /** The scheduled cycle currently executing, if any; awaited by stop(). */
  private inFlight: Promise<void> | null = null;
  /** Shared by concurrent stop() calls so shutdown runs once. */
  private stopping: Promise<void> | null = null;
  /** Set by the last poll: true when a full page suggests a backlog. */
  private hasMore = false;
  /** True while this instance holds the single-writer lease. */
  private holdsLease = false;
  /** Unknown event names already warned about; one warning per process. */
  private readonly unknownEvents = new Set<string>();
  /**
   * True until this process has run the contract-upgrade migration once
   * (#483). A deploy is what brings new handlers, so once per process is
   * exactly when there can be something new to replay.
   */
  private upgradeMigrationDue = true;
  /** Consecutive failed cycles; drives the backoff and is reset on success. */
  private failures = 0;
  /** Wall-clock ms of the last provider-metadata due-check (#159). */
  private lastMetadataCheckAt = 0;
  /** Wall-clock ms of the last operational data retention check (#142). */
  private lastRetentionCheckAt = 0;
  /** Structured health reporting (#492). */
  private readonly healthIntervalMs: number;
  private lastHealthAt = 0;
  private healthProcessed = 0;
  private healthErrors = 0;
  private lastQueueDepth = 0;
  private lastCursorLedger: number | null = null;
  private lastLatestLedger: number | null = null;
  /** Wall-clock ms of the last scheduled reconciliation attempt. */
  private lastReconcileAt = Date.now();
  /** Last non-terminal voucher visited by the bounded reconciliation pass. */
  private lastReconcileVoucherId: string | undefined;
  private reconciling = false;
  private backfillInFlight = false;
  private readonly lease: IndexerLease;
  private readonly shutdownTimeoutMs: number;
  private readonly voucherReader: VoucherReader;
  private readonly optionsReader: VoucherOptionsReader | undefined;
  /** Vouchers repaired during this process, so the repair log is one-per-voucher. */
  private readonly repairedVouchers = new Set<string>();
  private readonly rpcServer: Pick<rpc.Server, 'getEvents' | 'getLatestLedger' | 'getHealth'>;
  private readonly pageSize: number;
  private readonly reconcileIntervalMs: number;
  private readonly reconciliationRunner: (options: ReconcileOptions) => Promise<ReconcileResult>;
  private readonly db: typeof prisma;
  private readonly backfillSource: EventSource | undefined;
  private readonly autoBackfill: boolean;
  private readonly network: string;
  private readonly contracts: readonly string[];
  private readonly deployments: DeploymentEntry[];
  private readonly contractNames: ReadonlyMap<string, string>;
  private readonly faucetContractId: string | undefined;
  private readonly sponsorContractId: string | undefined;
  private readonly startLedger: number;
  private readonly pollMs: number;
  private readonly enableMetadataRefresh: boolean;
  private readonly decodePool: DecodeWorkerPool;

  constructor(
    private readonly log: FastifyBaseLogger,
    opts: IndexerOptions = {},
  ) {
    this.db = opts.db ?? prisma;
    this.lease = opts.lease ?? new IndexerLease(undefined, this.db);
    this.autoBackfill = opts.autoBackfill ?? true;
    this.network = opts.network ?? env.STELLAR_NETWORK;
    this.deployments = opts.deployments ?? getAllDeployments();
    this.faucetContractId = opts.faucetContractId ?? env.FAUCET_CONTRACT_ID;
    this.sponsorContractId = opts.sponsorContractId ?? process.env.SPONSOR_CONTRACT_ID;
    this.contracts = opts.contracts ?? [
      ...new Set([
        ...INDEXED_CONTRACTS,
        ...(this.sponsorContractId && !INDEXED_CONTRACTS.includes(this.sponsorContractId)
          ? [this.sponsorContractId]
          : []),
      ]),
    ];
    const names = new Map<string, string>([
      [env.REGISTRY_CONTRACT_ID, 'registry'],
      [env.VOUCHER_CONTRACT_ID, 'voucher'],
      [env.RECEIPT_CONTRACT_ID, 'receipt'],
      ...this.deployments.map((deployment) => [deployment.contractId, deployment.type] as const),
      ...(this.faucetContractId ? [[this.faucetContractId, 'faucet'] as const] : []),
      ...(this.sponsorContractId ? [[this.sponsorContractId, 'sponsor'] as const] : []),
    ]);
    this.contractNames = opts.contractNames
      ? new Map([...names, ...Object.entries(opts.contractNames)])
      : names;
    this.startLedger = opts.startLedger ?? env.INDEXER_START_LEDGER;
    this.pollMs = opts.pollMs ?? env.INDEXER_POLL_MS;
    this.enableMetadataRefresh = opts.enableMetadataRefresh ?? true;
    this.backfillSource =
      opts.backfillSource ??
      (this.autoBackfill && env.INDEXER_ARCHIVE_RPC_URL
        ? createServer(env.INDEXER_ARCHIVE_RPC_URL)
        : undefined);
    this.shutdownTimeoutMs = opts.shutdownTimeoutMs ?? env.SHUTDOWN_TIMEOUT_MS;
    this.voucherReader = opts.voucherReader ?? readVoucherFromChain;
    this.optionsReader =
      opts.optionsReader ?? (env.NODE_ENV === 'test' ? undefined : readVoucherOptionsFromChain);
    this.rpcServer = opts.rpcServer ?? server;
    this.pageSize = opts.pageSize ?? env.INDEXER_PAGE_SIZE;
    this.healthIntervalMs = opts.healthIntervalMs ?? env.INDEXER_HEALTH_INTERVAL_MS;
    this.reconcileIntervalMs = opts.reconcileIntervalMs ?? env.RECONCILE_INTERVAL_MS ?? 0;
    this.reconciliationRunner = opts.reconciliationRunner ?? reconcile;
    this.decodePool = new DecodeWorkerPool({
      workers: opts.workers ?? env.INDEXER_WORKERS,
      log: this.log,
    });
  }

  /** Configured decode-worker concurrency (1 means inline decoding). */
  get workerConcurrency(): number {
    return this.decodePool.concurrency;
  }

  async start(): Promise<void> {
    // Keep the normal test suite network-free; production starts always use
    // the RPC facade and fail before the indexer can silently do nothing.
    if (env.NODE_ENV !== 'test') {
      await validateContractIds(this.contracts, this.rpcServer as never);
    }
    // Initialize deployment tracking table from DEPLOYMENTS config.
    await this.initializeDeployments();

    const state = await this.db.indexerState.findUnique({ where: { id: 1 } });
    if (!state) {
      const from =
        this.startLedger > 0
          ? this.startLedger
          : (await withSpan('rpc.getLatestLedger', () => this.rpcServer.getLatestLedger()))
              .sequence;
      // upsert, not create: two instances booting together must not race to
      // insert the one row.
      await this.db.indexerState.upsert({
        where: { id: 1 },
        create: { id: 1, lastLedger: from },
        update: {},
      });
      this.log.info({ from }, 'indexer initialised');
    }
    this.holdsLease = await this.acquireLease();
    this.schedule();
  }

  /**
   * Populate the Deployment table from DEPLOYMENTS config + current contracts.
   * This is idempotent: existing rows are left alone, new ones are added.
   *
   * A row that did not exist is a deployment this process has not seen
   * before, which is exactly what #407 asks the indexer to announce. The
   * announcement is made after the insert, so the metric cannot count a
   * deployment the read model does not have. A peer that inserted the same
   * row first (two instances booting together) wins the insert and this one
   * stays silent, so a deploy is announced once, not once per replica.
   */
  private async initializeDeployments(): Promise<void> {
    const deployments = this.deployments;
    const seen = new Set<string>();
    for (const dep of deployments) {
      // getAllDeployments() lists the historical entries and the current
      // three, which can name the same id; counting it twice would make one
      // deployment look like two.
      if (seen.has(dep.contractId)) continue;
      seen.add(dep.contractId);

      try {
        await this.db.deployment.create({
          data: {
            type: dep.type,
            contractId: dep.contractId,
            fromLedger: dep.fromLedger,
            toLedger: dep.toLedger ?? null,
          },
        });
      } catch (err) {
        // P2002: the row exists, so this deployment was already recorded (by
        // a previous boot or by the other replica). Nothing new to announce.
        if ((err as { code?: unknown }).code === 'P2002') continue;
        throw err;
      }
      this.noteDeploymentDetected(dep);
    }
    this.log.info({ count: deployments.length }, 'deployment tracking initialized');
  }

  /** Records the metric, the operational event and the log line for #407. */
  private noteDeploymentDetected(dep: DeploymentEntry): void {
    const family = contractName(dep.contractId);
    const event = recordDeploymentDetected({
      contractId: dep.contractId,
      contract: family === 'unknown' ? 'other' : family,
      fromLedger: dep.fromLedger,
    });
    this.log.info({ ...event, toLedger: dep.toLedger ?? null }, 'new contract deployment detected');
  }

  /**
   * Stops scheduling new cycles and waits for the one in flight to commit.
   *
   * Render sends SIGTERM on every deploy. Exiting mid-cycle would roll back
   * the transaction and replay it on the next boot; harmless because the
   * handlers are idempotent, but finishing is faster and leaves the read
   * model immediately current for the replacement instance. The wait is
   * bounded by `shutdownTimeoutMs` so a wedged cycle cannot hang a deploy.
   * Safe to call more than once.
   */
  async stop(): Promise<void> {
    this.stopping ??= this.shutdown();
    return this.stopping;
  }

  private async shutdown(): Promise<void> {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }

    try {
      if (this.inFlight) {
        this.log.info(
          { timeoutMs: this.shutdownTimeoutMs },
          'waiting for the current indexer cycle to finish',
        );
        try {
          await withTimeout(this.inFlight, this.shutdownTimeoutMs);
          this.log.info('current indexer cycle finished; shutting down');
        } catch (err) {
          if (err instanceof CycleTimeoutError) {
            // Deliberately leave the lease alone. The abandoned cycle may still
            // commit, and letting a peer take the cursor while it does is the
            // one race the lease exists to prevent. It expires on its own.
            this.log.error(
              { timeoutMs: this.shutdownTimeoutMs },
              'current indexer cycle did not finish before shutdown; leaving the lease to expire',
            );
            return;
          }
          // The cycle itself failed; the lease can still be handed back.
          this.log.warn({ err }, 'current indexer cycle failed while shutting down');
        }
      }

      if (this.holdsLease) {
        this.holdsLease = false;
        await this.lease.release();
      }
    } finally {
      await this.decodePool.close();
    }
  }

  /**
   * Starts one scheduled cycle and remembers it so `stop()` can wait for it.
   * The cycle body handles its own errors, so this promise never rejects.
   */
  private cycle(): Promise<void> {
    if (this.stopped) return Promise.resolve();
    const work = this.runCycle();
    this.inFlight = work;
    return work.finally(() => {
      if (this.inFlight === work) this.inFlight = null;
    });
  }

  /**
   * Runs one scheduled cycle: renew or take the lease, then poll. A standby
   * instance does not touch the cursor; it just retries until the lease is
   * free or expired.
   */
  private async runCycle(): Promise<void> {
    if (this.stopped) return;
    try {
      if (this.holdsLease && !(await this.lease.refresh())) {
        this.holdsLease = false;
        this.log.warn('indexer lease lost; standing by');
      }
      if (!this.holdsLease) {
        this.holdsLease = await this.acquireLease();
      }
      // Shutdown may have raced the awaits above; never start work after
      // stop(), and hand the lease back if it was taken mid-cycle.
      if (this.stopped) {
        if (this.holdsLease) {
          this.holdsLease = false;
          await this.lease.release();
        }
        return;
      }
      if (this.holdsLease) {
        await this.tick();
        await this.reconcileIfDue();
      } else {
        // Standing by is not a failure. Nothing was attempted against the
        // RPC, so an earlier streak must not keep this instance backing
        // off while it is only waiting for the lease to come free.
        this.failures = 0;
      }
    } catch (err) {
      this.noteFailure(err, 'indexer lease check failed');
    } finally {
      this.schedule();
    }
  }

  private async acquireLease(): Promise<boolean> {
    if (this.stopped) return false;
    if (await this.lease.acquire()) {
      this.log.info(
        { owner: this.lease.owner, ttlMs: this.lease.ttlMs },
        'indexer lease acquired; this instance is active',
      );
      return true;
    }
    this.log.info({ owner: this.lease.owner }, 'another indexer holds the lease; standing by');
    return false;
  }

  private schedule(): void {
    if (this.stopped) return;
    const delay =
      this.failures > 0
        ? nextDelay(this.failures, this.pollMs)
        : nextPollDelay(this.hasMore && this.holdsLease, this.pollMs);
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.cycle();
    }, delay);
  }

  /** Consecutive failed cycles. Exposed for tests and for the backoff. */
  get failureStreak(): number {
    return this.failures;
  }

  /**
   * Records a failed cycle.
   *
   * The whole streak is one incident, so it is reported once at full
   * volume; the attempts in between are debug-level, which keeps an hour
   * of RPC downtime from burying everything else in the log.
   */
  private noteFailure(err: unknown, msg: string): void {
    this.failures += 1;
    this.healthErrors += 1;
    this.hasMore = false;
    if (this.failures === 1) {
      this.log.error({ err }, msg);
    } else {
      this.log.debug(
        { err, failures: this.failures, nextDelayMs: nextDelay(this.failures, this.pollMs) },
        `${msg} (retrying with backoff)`,
      );
    }
  }

  /** Records a cycle that worked, ending any backoff. */
  private noteSuccess(): void {
    if (this.failures === 0) return;
    this.log.info({ afterFailures: this.failures }, 'indexer recovered');
    this.failures = 0;
  }

  /** Exposed for tests and for a manual catch-up endpoint. */
  async tick(): Promise<number> {
    if (this.running || this.reconciling) return 0;
    this.running = true;
    try {
      const applied = await withSpan('indexer.cycle', async (span) => {
        const n = await this.poll();
        span.setAttribute('indexer.events_applied', n);
        return n;
      });
      await this.processBackfillIfDue();
      this.noteSuccess();
      return applied;
    } catch (err) {
      this.noteFailure(err, 'indexer poll failed');
      return 0;
    } finally {
      this.running = false;
      this.maybeEmitHealth();
    }
  }

  /**
   * Emits one structured health log entry per interval (#492).
   *
   * Monitoring dashboards consume these lines for processed rate, queue depth
   * (the number of ledgers waiting behind the cursor) and error count (failed
   * cycles plus skipped events in the interval). The first completed cycle
   * always emits one so an operator sees data immediately.
   */
  /** Remembers where the last successful poll left the cursor (#492). */
  private noteHealthPosition(latestLedger: number, cursorLedger: number): void {
    this.lastLatestLedger = latestLedger;
    this.lastCursorLedger = cursorLedger;
    this.lastQueueDepth = Math.max(0, latestLedger - cursorLedger);
  }

  private maybeEmitHealth(): void {
    const now = Date.now();
    if (this.lastHealthAt !== 0 && now - this.lastHealthAt < this.healthIntervalMs) return;

    const windowMs =
      this.lastHealthAt === 0
        ? Math.max(1, this.healthIntervalMs)
        : Math.max(1, now - this.lastHealthAt);
    const processed = this.healthProcessed;
    const errorCount = this.healthErrors;
    const processedRate = Number(((processed * 1000) / windowMs).toFixed(2));
    const queueDepth = this.lastQueueDepth;

    this.log.info(
      {
        event: 'indexer_health',
        processedRate,
        processed,
        queueDepth,
        lagLedgers: queueDepth,
        errorCount,
        intervalMs: windowMs,
        cursorLedger: this.lastCursorLedger,
        latestLedger: this.lastLatestLedger,
        failureStreak: this.failures,
      },
      'indexer health',
    );

    this.lastHealthAt = now;
    this.healthProcessed = 0;
    this.healthErrors = 0;
  }

  /**
   * Runs one bounded reconciliation pass after an indexing cycle, only while
   * this process holds the lease. Keeping it inside the cycle prevents the
   * scheduled pass from overlapping either a poll or shutdown.
   */
  private async reconcileIfDue(): Promise<void> {
    if (
      this.stopped ||
      this.reconcileIntervalMs <= 0 ||
      Date.now() - this.lastReconcileAt < this.reconcileIntervalMs
    ) {
      return;
    }

    this.lastReconcileAt = Date.now();
    this.reconciling = true;
    const startedAt = Date.now();
    try {
      const result = await this.reconciliationRunner({
        read: this.voucherReader,
        readOptions: readVoucherOptionsFromChain,
        sample: 25,
        limit: 100,
        ...(this.lastReconcileVoucherId ? { afterId: this.lastReconcileVoucherId } : {}),
        log: this.log,
      });
      this.lastReconcileVoucherId = result.lastVoucherId ?? undefined;
      indexerReconcileOpenMismatches.set(result.openMismatches);
      this.log.info(
        {
          ...result,
          durationMs: Date.now() - startedAt,
        },
        'scheduled reconciliation completed',
      );
    } catch (err) {
      this.log.warn({ err }, 'scheduled reconciliation failed');
    } finally {
      indexerReconcileDuration.observe((Date.now() - startedAt) / 1000);
      this.reconciling = false;
    }
  }

  /**
   * Hands a committed batch to the live streams.
   *
   * Runs after the transaction, never inside it: a stream that told a client
   * about a status the cycle then rolled back would be worse than no stream at
   * all, and would be a claim the read model cannot support.
   *
   * Returns early when nothing is watching, which is every run of the indexer
   * as a separate process and every backfill, so those stay free of the extra
   * read below. When some event did not carry its clinic, one batched query
   * resolves all of them — never one per event.
   *
   * A voucher that is not in the read model at all is not published. That is
   * the case when its `voucher_created` was never indexed, so the status
   * update matched no row: the stream reports the projection, and pushing a
   * status for a voucher no route can serve would be a lie.
   */
  private async publish(pending: readonly PendingSignal[]): Promise<void> {
    if (!hasStreamListeners()) return;

    const unresolved = [
      ...new Set(pending.filter((p) => p.providerAddress === null).map((p) => p.voucherId)),
    ];
    let providerById = new Map<string, string>();
    if (unresolved.length > 0) {
      const rows = await this.db.voucher.findMany({
        where: { id: { in: unresolved } },
        select: { id: true, providerAddress: true },
      });
      providerById = new Map(rows.map((r) => [r.id, r.providerAddress]));
    }

    const signals: VoucherSignal[] = [];
    for (const p of pending) {
      const providerAddress = p.providerAddress ?? providerById.get(p.voucherId);
      if (!providerAddress) continue;
      signals.push({
        id: p.id,
        type: p.type,
        voucherId: p.voucherId,
        providerAddress,
        status: p.status,
        ledger: p.ledger,
        txHash: p.txHash,
        at: p.at.toISOString(),
      });
    }
    publishVoucherSignals(signals);
  }

  /**
   * Publishes after a cycle that committed, and never breaks one.
   *
   * The events are already in the database and the cursor has already moved,
   * so a stream that cannot be served must not be reported as an indexing
   * failure: that would back the indexer off, dirty `/ready` and hide the fact
   * that the read model is fine.
   */
  private publishCommitted(pending: readonly PendingSignal[]): Promise<void> {
    if (pending.length === 0) return Promise.resolve();
    return this.publish(pending).catch((err: unknown) => {
      this.log.warn({ err, events: pending.length }, 'live stream update failed');
    });
  }

  private async poll(): Promise<number> {
    // Reset first: any early return below means no backlog was detected.
    this.hasMore = false;

    const state = await this.db.indexerState.findUniqueOrThrow({ where: { id: 1 } });
    recordIndexerPaused(state.paused);
    if (state.paused) {
      this.hasMore = false;
      return 0;
    }
    // Before the new range: held events are older than anything it holds.
    await this.migrateUpgradesIfDue();
    let startLedger = state.lastLedger + 1;

    const health = await withSpan('rpc.getHealth', () => this.rpcServer.getHealth());
    if (startLedger < health.oldestLedger) {
      if (env.INDEXER_ACCEPT_RETENTION_GAP === 'true' && !this.backfillSource) {
        // The operator chose to accept the gap (RUNBOOK option B): nothing can
        // serve these ledgers, so move past them instead of halting. The
        // retention edge advances with every ledger, so resuming exactly at
        // it would fall outside again by the next poll and never read an
        // event; resume a margin inside the window and read in this poll.
        const resumeFrom = Math.min(
          health.oldestLedger + RETENTION_EDGE_MARGIN_LEDGERS,
          health.latestLedger,
        );
        await this.db.indexerState.update({
          where: { id: 1 },
          data: {
            lastLedger: resumeFrom - 1,
            gap: false,
            gapOldestLedger: null,
            gapCursorLedger: null,
          },
        });
        this.log.warn(
          { skippedFrom: startLedger, skippedTo: resumeFrom - 1, resumeFrom },
          'accepted RPC retention gap (INDEXER_ACCEPT_RETENTION_GAP=true); ' +
            'events in the skipped range are not in this database',
        );
        state.lastLedger = resumeFrom - 1;
        state.gap = false;
        startLedger = resumeFrom;
      }
    }
    if (startLedger < health.oldestLedger) {
      if (!state.gap) {
        await this.db.indexerState.update({
          where: { id: 1 },
          data: {
            gap: true,
            gapOldestLedger: health.oldestLedger,
            gapCursorLedger: state.lastLedger,
          },
        });
        this.log.error(
          {
            startLedger,
            oldestLedger: health.oldestLedger,
            cursorLedger: state.lastLedger,
          },
          'indexer has fallen outside the RPC retention window; ' +
            'queued a backfill job — see docs/RUNBOOK.md',
        );
      }
      for (const range of detectMissingLedgerRanges(
        {
          lastLedger: state.lastLedger,
          gap: true,
          gapCursorLedger: state.gapCursorLedger ?? state.lastLedger,
          gapOldestLedger: state.gapOldestLedger ?? health.oldestLedger,
        },
        health.oldestLedger,
      )) {
        const { job, created } = await enqueueBackfillJob(this.db, range, 'retention_gap');
        if (created) {
          this.log.warn(
            { jobId: job.id, fromLedger: job.fromLedger, toLedger: job.toLedger },
            'automatic backfill job queued for missing ledger range',
          );
        }
      }
      recordIndexerLag(this.network, health.latestLedger - state.lastLedger);
      return 0;
    }
    if (startLedger > health.latestLedger) {
      // Caught up: nothing to read is still a poll that worked.
      recordIndexerLag(this.network, health.latestLedger - state.lastLedger);
      this.noteHealthPosition(health.latestLedger, state.lastLedger);
      markIndexerSuccess();
      return 0;
    }

    const { events, throughLedger, hasMore } = await withSpan('rpc.getContractEvents', () =>
      collectEvents(this.rpcServer, {
        startLedger,
        contractIds: this.contracts,
        pageSize: this.pageSize,
      }),
    );
    this.hasMore = hasMore;

    const advanceTo = Math.max(state.lastLedger, throughLedger);
    const appliedByName = new Map<string, number>();
    const skippedByName = new Map<string, number>();
    /** Voucher events that committed, kept aside until the transaction ends. */
    const pending: PendingSignal[] = [];
    let applied = 0;

    // Decode the whole page off the main thread when workers are configured
    // (#438). Decoding is pure CPU work, so this parallelises cleanly while
    // projection below stays in ledger order inside the single-writer
    // transaction. Results preserve the RPC order.
    const decodedEvents = await withSpan('indexer.decode_events', async (span) => {
      span.setAttribute('indexer.events_received', events.length);
      span.setAttribute('indexer.workers', this.decodePool.concurrency);
      return this.decodePool.decode(events as never[]);
    });

    // The whole cycle commits together with the cursor: a crash anywhere
    // leaves both untouched and the next poll replays the same range. Each
    // event runs in a savepoint so one failing event rolls back only itself.
    //
    // The span around it is the honest "database queries" half of the cycle:
    // it is bounded by the commit itself, so a slow transaction is visible
    // even before per-query Prisma instrumentation is considered (#54).
    await withSpan('db.transaction', async (span) => {
      span.setAttribute('indexer.ledger.start', state.lastLedger);
      span.setAttribute('indexer.ledger.through', advanceTo);
      return this.db.$transaction(
        async (tx) => {
          for (let i = 0; i < events.length; i += 1) {
            const raw = events[i]!;
            const decoded = decodedEvents[i];
            if (!decoded) continue;
            await tx.$executeRaw`SAVEPOINT event`;
            try {
              const signal = await this.project(decoded, tx, raw as RawEvent);
              await tx.$executeRaw`RELEASE SAVEPOINT event`;
              applied += 1;
              recordEventLatency(decoded.ledgerClosedAt);
              if (signal) pending.push(signal);
              const labels = eventMetricLabels(this.contractType(decoded.contractId), decoded.name);
              const key = `${labels.contract}:${labels.name}`;
              appliedByName.set(key, (appliedByName.get(key) ?? 0) + 1);
            } catch (err) {
              // A database that is unreachable has not judged this event; it
              // has failed the whole cycle. Dead-lettering it would move the
              // cursor past an event that is perfectly valid and lose it from
              // the read model until someone retries by hand (#484). Rethrow
              // instead: the transaction rolls back, the cursor stays, and the
              // indexer's backoff retries the same range.
              if (isDatabaseUnavailable(err)) throw err;
              await tx.$executeRaw`ROLLBACK TO SAVEPOINT event`;
              await tx.$executeRaw`RELEASE SAVEPOINT event`;
              // One malformed event must not wedge the whole pipeline. It is
              // kept in FailedEvent so the gap in the read model is durable,
              // and the tx hash and ledger make it reproducible.
              await recordFailure(tx, raw as never, decoded, err);
              const labels = eventMetricLabels(this.contractType(decoded.contractId), decoded.name);
              const key = `${labels.contract}:${labels.name}`;
              skippedByName.set(key, (skippedByName.get(key) ?? 0) + 1);
              this.healthErrors += 1;
              this.log.warn(
                {
                  err,
                  event: decoded.name,
                  id: decoded.id,
                  txHash: decoded.txHash,
                  ledger: decoded.ledger,
                },
                'event skipped',
              );
            }
          }

          await tx.indexerState.update({
            where: { id: 1 },
            data: {
              lastLedger: advanceTo,
              ...(advanceTo >= health.oldestLedger
                ? { gap: false, gapOldestLedger: null, gapCursorLedger: null }
                : {}),
            },
          });
        },
        // Sized for a busy range on a remote database, not the 5s default.
        { timeout: 120_000, maxWait: 10_000 },
      );
    });

    // Counted after the commit so a rolled-back cycle is not double counted
    // when it replays.
    for (const [key, n] of appliedByName) {
      const [contract, name] = key.split(':') as [string, string];
      eventsApplied.inc({ contract, name }, n);
    }
    for (const [key, n] of skippedByName) {
      const [contract, name] = key.split(':') as [string, string];
      eventsSkipped.inc({ contract, name }, n);
    }
    recordIndexerLag(this.network, health.latestLedger - advanceTo);
    this.noteHealthPosition(health.latestLedger, advanceTo);
    this.healthProcessed += applied;
    markIndexerSuccess();

    await this.publishCommitted(pending);

    // After the commit, never inside it: a slow or hostile metadata host
    // must not hold the cursor's transaction open, and a rejected document
    // must not fail the cycle (the read model is already current).
    await this.refreshMetadataIfDue();
    await this.purgeRetentionIfDue();

    if (applied > 0) {
      this.log.info({ applied, throughLedger: advanceTo }, 'indexed events');
    }
    return applied;
  }

  /**
   * Projects one decoded event into the read model.
   *
   * Public so tests can drive handlers directly, with a decoded event, and
   * without an RPC.
   */
  async applyEvent(e: DecodedEvent): Promise<void> {
    // Handlers write several rows; one transaction keeps an event atomic.
    const pending = await this.db.$transaction((tx) => this.project(e, tx));
    recordEventLatency(e.ledgerClosedAt);
    if (pending) await this.publishCommitted([pending]);
  }

  /**
   * Drains queued automatic backfill jobs when an archive RPC is configured.
   * A failure leaves the job pending for the next cycle; it never turns a
   * healthy poll into a failed one.
   */
  private async processBackfillIfDue(): Promise<void> {
    if (!this.autoBackfill || !this.backfillSource || this.backfillInFlight) return;
    this.backfillInFlight = true;
    try {
      const result = await runBackfillJobs({
        db: this.db,
        source: this.backfillSource,
        contractIds: this.contracts,
        applyEvent: (event) => this.applyEvent(event),
        log: this.log,
        pageSize: this.pageSize,
      });
      if (result.completed > 0 || result.failed > 0) {
        this.log.info(result, 'automatic backfill pass finished');
      }
    } catch (err) {
      this.log.warn({ err }, 'automatic backfill pass failed');
    } finally {
      this.backfillInFlight = false;
    }
  }

  /**
   * Fetches the metadata of every clinic whose URI is new or a day old.
   *
   * Only reachable while this instance holds the single-writer lease (it
   * runs inside `poll`), so N replicas produce one fetch per URI per day.
   * Its own failure is logged and dropped: metadata is a directory
   * convenience, and losing it must never look like an indexing failure.
   */
  private async refreshMetadataIfDue(): Promise<void> {
    if (!this.enableMetadataRefresh) return;
    const now = Date.now();
    if (now - this.lastMetadataCheckAt < METADATA_CHECK_INTERVAL_MS) return;
    this.lastMetadataCheckAt = now;
    try {
      await refreshDueProviderMetadata({ log: this.log });
    } catch (err) {
      this.log.warn({ err }, 'provider metadata refresh failed');
    }
  }

  /**
   * Replays events held for a contract upgrade once this build can handle
   * them (#483). Runs on the first poll of the process, outside the cycle's
   * transaction. Its failure is logged and retried next poll, never allowed
   * to stop indexing: the held events are durable, and new ones keep
   * arriving whether or not the old ones have been replayed yet.
   */
  private async migrateUpgradesIfDue(): Promise<void> {
    if (!this.upgradeMigrationDue) return;
    try {
      const result = await this.migrateUpgrades();
      this.upgradeMigrationDue = false;
      if (result.pending > 0) {
        this.log.warn(
          { pending: result.pending },
          'contract upgrades pending: a monitored contract emits events this build ' +
            'has no handler for; they are held and will be replayed by a build that does ' +
            '(see docs/RUNBOOK.md)',
        );
      }
    } catch (err) {
      this.log.warn({ err }, 'contract upgrade migration failed; retrying next poll');
    }
  }

  /** Runs the contract-upgrade migration now. Public for tests and scripts. */
  migrateUpgrades(): Promise<UpgradeMigrationResult> {
    return migrateContractUpgrades({
      handles: (name) => PROJECTED_EVENTS.has(name),
      apply: (e) => this.applyEvent(e),
      log: this.log,
    });
  }

  /**
   * Purges delivered webhooks and resolved failed events older than RETENTION_DAYS.
   * Runs at most once an hour while this instance holds the single-writer lease.
   */
  private async purgeRetentionIfDue(): Promise<void> {
    const now = Date.now();
    if (now - this.lastRetentionCheckAt < 60 * 60 * 1000) return;
    this.lastRetentionCheckAt = now;
    try {
      await purgeExpiredOperationalData({ client: this.db });
      // No-op unless EVENT_RETENTION_DAYS is set (#275).
      await pruneContractEvents({ client: this.db });
    } catch (err) {
      this.log.warn({ err }, 'operational data retention cleanup failed');
    }
  }

  /**
   * Applies one event using `db`, which is the poll cycle's transaction.
   *
   * Returns the voucher event's stream signal — what this process should tell
   * live clients once the transaction has committed — and `null` for anything
   * that is not a voucher state change. Nothing is published here: the caller
   * holds the transaction, and only it knows whether the writes survive.
   */
  private async project(
    e: DecodedEvent,
    db: Db,
    raw?: RawEvent,
    recordLog = true,
  ): Promise<PendingSignal | null> {
    // Logged in the same transaction as the projection, so the log can never
    // claim an event whose projection rolled back, or the reverse.
    if (recordLog) await this.recordEvent(db, e);
    const d = e.fields;

    const voucherCtx: VoucherHandlerContext = {
      voucherReader: this.voucherReader,
      optionsReader: this.optionsReader,
      repairedVouchers: this.repairedVouchers,
      log: this.log,
    };

    switch (e.name) {
      case 'provider_registered':
        await onProviderRegistered(db, e, { log: this.log });
        return null;
      case 'provider_status_changed':
        await onProviderStatus(db, e);
        return null;
      case 'provider_metadata_changed':
        await onProviderMetadataChanged(db, e);
        return null;
      case 'capacity_changed':
        await onCapacityChanged(db, e);
        return null;
      case 'service_upserted':
        await onServiceUpserted(db, e);
        return null;
      case 'service_price_scheduled':
        await onServicePriceScheduled(db, e);
        return null;
      case 'service_removed':
        await onServiceRemoved(db, d);
        return null;
      case 'admin_proposed':
        await onAdminProposed(db, e);
        return null;
      case 'admin_changed':
        await onAdminChanged(db, e);
        return null;
      case 'attester_added':
        await onAttesterAdded(db, e);
        return null;
      case 'attester_removed':
        await onAttesterRemoved(db, e);
        return null;
      case 'dispute_resolved':
        await onDisputeResolved(db, e);
        return null;
      case 'voucher_created':
        return onVoucherCreated(db, e);
      case 'voucher_claimed':
        return onVoucherClaimed(db, e, voucherCtx);
      case 'voucher_attested':
        return onVoucherAttested(db, e, voucherCtx);
      case 'voucher_disputed':
        return onVoucherDisputed(db, e, voucherCtx);
      case 'voucher_settled':
        return onVoucherSettled(db, e, voucherCtx);
      case 'voucher_refunded':
        return onVoucherRefunded(db, e, voucherCtx);
      case 'receipt_minted':
        await onReceiptMinted(db, e);
        // Not published: the settlement it follows is already on the stream,
        // and this event's payload includes the beneficiary reference.
        return null;
      case 'dripped':
        await onDripped(db, e);
        return null;
      case 'budget_deposited':
        await onSponsorBudget(db, e, 'Deposited');
        return null;
      case 'budget_withdrawn':
        await onSponsorBudget(db, e, 'Withdrawn');
        return null;
      case 'rules_set':
        await onSponsorRules(db, e);
        return null;
      case 'match_created':
        await onMatchCreated(db, e);
        return null;
      case 'match_settled':
        await onMatchResolved(db, e, 'Settled');
        return null;
      case 'match_refunded':
        await onMatchResolved(db, e, 'Refunded');
        return null;
      default:
        if (UPGRADE_EVENTS.has(e.name)) {
          await this.noteUpgrade(db, e);
          return null;
        }
        // Known-but-unprojected events stay silent; anything else is a name
        // this backend has never seen, held for replay and reported once per
        // process.
        await this.noteUnknown(db, e, raw);
        return null;
    }
  }

  /**
   * The metric and upgrade-record label for the contract that emitted `e`.
   *
   * Always one of a fixed set of literals: the label is logged, and the
   * deployment list it is looked up in is read from the environment, so the
   * lookup result itself is never what gets written out.
   */
  private contractLabelOf(contractId: string): ContractLabel {
    if (contractId === env.FAUCET_CONTRACT_ID) return 'faucet';
    if (contractId === process.env.SPONSOR_CONTRACT_ID) return 'sponsor';
    const name = contractName(contractId);
    return CONTRACT_LABELS.find((label) => label === name) ?? 'unknown';
  }

  /** A monitored contract announced its own upgrade (#483). */
  private async noteUpgrade(db: Db, e: DecodedEvent): Promise<void> {
    const contract = this.contractLabelOf(e.contractId);
    if (!(await recordUpgradeEvent(db, e, contract))) return;
    // The contract id itself is stored on the `ContractUpgrade` row; the log
    // carries only the fixed label, so nothing read from the environment is
    // written out.
    this.log.warn(
      { event: e.name, contract, txHash: e.txHash, ledger: e.ledger },
      'contract upgrade detected',
    );
  }

  /**
   * An event name with no handler: a sign the contract was upgraded (#483).
   * The event is held so a build with the handler can replay it, instead of
   * being dropped as it used to be.
   */
  private async noteUnknown(db: Db, e: DecodedEvent, raw?: RawEvent): Promise<void> {
    if (IGNORED_EVENTS.has(e.name)) return;
    const contract = this.contractLabelOf(e.contractId);
    const opened = await recordNewEventType(db, e, contract, raw);
    if (!opened && this.unknownEvents.has(e.name)) return;
    this.unknownEvents.add(e.name);
    this.log.warn(
      {
        event: e.name,
        contract,
        id: e.id,
        txHash: e.txHash,
        ledger: e.ledger,
        unknownEventNames: this.unknownEvents.size,
      },
      'unknown event held for replay: contract upgrade suspected; ' +
        'this name will not be logged again',
    );
  }

  /** Contract family label for a contract id, falling back to the env map. */
  private contractType(contractId: string): string {
    return this.contractNames.get(contractId) ?? contractName(contractId);
  }

  /** Appends the event to the append-only log. Idempotent on the event id. */
  /** One append-only log row for `e`, shared by recordEvent and applyEvents. */
  private contractEventRow(e: DecodedEvent): Prisma.ContractEventCreateManyInput {
    return {
      id: e.id,
      contractId: e.contractId,
      contract: this.contractType(e.contractId),
      name: e.name,
      ledger: e.ledger,
      txHash: e.txHash,
      closedAt: e.ledgerClosedAt,
      voucherId: voucherIdOf(e.fields),
      data: serialiseEventData(e.fields),
    };
  }

  /**
   * Applies an already-decoded batch, as the backfill CLI feeds it.
   *
   * Each event runs in its own savepoint so one bad row is dead-lettered
   * rather than losing the batch, and the log rows are written in one COPY
   * at the end instead of an upsert per event (#428).
   */
  async applyEvents(items: readonly EventBatchItem[]): Promise<number> {
    if (items.length === 0) return 0;
    const logRows: Prisma.ContractEventCreateManyInput[] = [];
    const pending: PendingSignal[] = [];
    let applied = 0;

    await this.db.$transaction(
      async (tx) => {
        for (const { raw, decoded } of items) {
          await tx.$executeRaw`SAVEPOINT event`;
          try {
            const signal = await this.project(decoded, tx, raw as RawEvent, false);
            await tx.$executeRaw`RELEASE SAVEPOINT event`;
            applied += 1;
            recordEventLatency(decoded.ledgerClosedAt);
            if (signal) pending.push(signal);
            logRows.push(this.contractEventRow(decoded));
          } catch (err) {
            await tx.$executeRaw`ROLLBACK TO SAVEPOINT event`;
            await tx.$executeRaw`RELEASE SAVEPOINT event`;
            await recordFailure(tx, raw as never, decoded, err);
            this.log.warn(
              {
                err,
                event: decoded.name,
                id: decoded.id,
                txHash: decoded.txHash,
                ledger: decoded.ledger,
              },
              'event skipped',
            );
          }
        }
      },
      { timeout: 120_000, maxWait: 10_000 },
    );

    await bulkLoadRows({
      table: 'ContractEvent',
      columns: [
        'id',
        'contractId',
        'contract',
        'name',
        'ledger',
        'txHash',
        'closedAt',
        'voucherId',
        'data',
      ],
      rows: logRows,
      onConflictDoNothing: true,
      fallback: async (rows) => {
        if (rows.length === 0) return;
        const ids = [...new Set(rows.map((row) => row.id))];
        const existing = await this.db.contractEvent.findMany({
          where: { id: { in: ids } },
          select: { id: true },
        });
        const have = new Set(existing.map((row) => row.id));
        const missing = rows.filter((row) => !have.has(row.id));
        if (missing.length > 0) {
          await this.db.contractEvent.createMany({ data: missing });
        }
      },
    });

    await this.publishCommitted(pending);
    return applied;
  }

  /** Appends the event to the append-only log. Idempotent on the event id. */
  private async recordEvent(db: Db, e: DecodedEvent): Promise<void> {
    await db.contractEvent.upsert({
      where: { id: e.id },
      create: this.contractEventRow(e),
      update: {},
    });
  }
}
