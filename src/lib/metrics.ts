import { collectDefaultMetrics, Counter, Gauge, Histogram } from 'prom-client';

import { registry } from './metrics-registry.js';
export { registry } from './metrics-registry.js';

import { prisma } from '../db.js';
import { TOPIC_FIELDS } from '../stellar/events.js';

/**
 * Prometheus metrics, exposed at `/metrics`.
 *
 * Indexer figures are updated by the indexer, so they are populated in the
 * process that runs it (combined mode, or the worker). A split API process
 * serves the HTTP and process metrics only.
 */
collectDefaultMetrics({ register: registry });

/** Wall-clock ms of the last poll that completed, or null before the first. */
let lastSuccessAt: number | null = null;

export function markIndexerSuccess(now: number = Date.now()): void {
  lastSuccessAt = now;
}

/** Persisted RPC retention gap: 1 requires manual recovery, 0 is healthy. */
export const indexerGap = new Gauge({
  name: 'indexer_gap',
  help: 'Whether the indexer cursor has fallen outside RPC event retention',
  registers: [registry],
  async collect() {
    try {
      const state = await prisma.indexerState.findUnique({
        where: { id: 1 },
        select: { gap: true },
      });
      this.set(state?.gap ? 1 : 0);
    } catch {
      // Retain the last observed state if the database is unavailable.
    }
  },
});

export const indexerLagLedgers = new Gauge({
  name: 'indexer_lag_ledgers',
  help: 'Ledgers between the chain tip and the indexer cursor after the last poll',
  registers: [registry],
});

/** Per-network indexer lag for multi-network deployments (#441). */
export const indexerNetworkLagLedgers = new Gauge({
  name: 'indexer_network_lag_ledgers',
  help: 'Ledgers between the chain tip and the indexer cursor per network after the last poll',
  labelNames: ['network'],
  registers: [registry],
});

const lastLagByNetwork = new Map<string, number>();

/**
 * Records one network's lag and keeps the aggregate gauge at the worst lag,
 * so the existing `indexer_lag_ledgers` alert still fires when any network
 * falls behind in a parallel deployment.
 */
export function recordIndexerLag(network: string, lag: number): void {
  const value = Math.max(0, lag);
  lastLagByNetwork.set(network, value);
  indexerNetworkLagLedgers.set({ network }, value);
  indexerLagLedgers.set(Math.max(0, ...lastLagByNetwork.values()));
}

export const indexerSecondsSinceSuccess = new Gauge({
  name: 'indexer_seconds_since_success',
  help: 'Seconds since the last poll that completed without error',
  registers: [registry],
  collect() {
    if (lastSuccessAt !== null) this.set((Date.now() - lastSuccessAt) / 1000);
  },
});

/**
 * Open reconciliation mismatches (#220).
 *
 * The rows live in the read model, and the reconcile job is a one-shot
 * process, so a gauge set only there would never be scraped. Reading the count
 * when `/metrics` is collected keeps the exposed value honest in whichever
 * process serves HTTP; the explicit setter below makes a run of `reconcile()`
 * visible immediately in that process too.
 */
export const reconcileMismatches = new Gauge({
  name: 'reconcile_mismatches',
  help: 'Reconciliation mismatches currently recorded against the read model',
  registers: [registry],
  async collect() {
    try {
      this.set(await prisma.reconcileMismatch.count());
    } catch {
      // Keep the last known value. A database outage is reported by /ready
      // and the request log; inventing a zero here would silence the alert.
    }
  },
});

/** Updates the gauge in the process that has just finished a reconcile run. */
export function recordReconcileMismatches(count: number): void {
  reconcileMismatches.set(count);
}

/**
 * Whether the indexer is paused (#220): 1 paused, 0 running.
 *
 * `IndexerState.paused` is the authoritative flag, set by the pause/resume
 * scripts. Collecting from the database avoids a process-local gauge that
 * starts at zero and hides a pause that was requested before this process
 * booted. `SciIndexerPausedTooLong` uses `for: 1h`, so a restart does not
 * invent a pause that has lasted an hour.
 */
export const indexerPaused = new Gauge({
  name: 'indexer_paused',
  help: 'Whether the indexer is paused (1) or running (0)',
  registers: [registry],
  async collect() {
    try {
      const state = await prisma.indexerState.findUnique({
        where: { id: 1 },
        select: { paused: true },
      });
      this.set(state?.paused ? 1 : 0);
    } catch {
      // As above: keep the last known value rather than reporting a fake
      // "running" state while the database is unreachable.
    }
  },
});

/** Updates the gauge in the process that changed the pause flag. */
export function recordIndexerPaused(paused: boolean): void {
  indexerPaused.set(paused ? 1 : 0);
}

/**
 * Contract upgrades whose new events the read model has not caught up with
 * (#483). Read from the database at scrape time, like `indexer_paused`, so an
 * API replica reports the same number as the indexer that detected them,
 * and a restart does not reset it to zero while the upgrade is unresolved.
 */
export const indexerContractUpgradesPending = new Gauge({
  name: 'indexer_contract_upgrades_pending',
  help: 'Detected contract upgrades whose new event types are not yet projected',
  registers: [registry],
  async collect() {
    try {
      this.set(await prisma.contractUpgrade.count({ where: { status: 'pending' } }));
    } catch {
      // Keep the last known value while the database is unreachable.
    }
  },
});

/** Only fixed contract families and decoder-recognised event names become labels. */
const KNOWN_EVENT_NAMES = new Set([...Object.keys(TOPIC_FIELDS), 'initialized', 'minter_changed']);
const KNOWN_CONTRACTS = new Set(['registry', 'voucher', 'receipt', 'faucet', 'sponsor']);

export function eventMetricLabels(
  contract: string,
  name: string,
): { contract: string; name: string } {
  return {
    contract: KNOWN_CONTRACTS.has(contract) ? contract : 'other',
    name: KNOWN_EVENT_NAMES.has(name) ? name : 'other',
  };
}

export const eventsApplied = new Counter({
  name: 'events_applied_total',
  help: 'Contract events projected into the read model',
  labelNames: ['contract', 'name'],
  registers: [registry],
});

export const eventsSkipped = new Counter({
  name: 'events_skipped_total',
  help: 'Contract events that failed to project and were recorded as failed',
  labelNames: ['contract', 'name'],
  registers: [registry],
});

/**
 * New contract deployments the indexer has detected (#407).
 *
 * A redeployment is the moment every dashboard's contract id becomes stale,
 * so it is a counter rather than a log line nobody watches: `increase(...)`
 * over a deploy window is the alert, and the `contract` label is the bounded
 * family, never the id (which would make one series per deployment).
 */
export const deploymentsDetected = new Counter({
  name: 'deployments_detected_total',
  help: 'New contract deployments detected while tracking deployments',
  labelNames: ['contract'],
  registers: [registry],
});

export const indexerEventLatency = new Histogram({
  name: 'indexer_event_latency_seconds',
  help: 'Seconds between ledger close and the event being projected in the read model',
  buckets: [0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
  registers: [registry],
});

export const indexerReconcileDuration = new Histogram({
  name: 'indexer_reconcile_duration_seconds',
  help: 'Duration of scheduled read-model reconciliation passes',
  buckets: [0.1, 0.5, 1, 2.5, 5, 10, 30, 60, 120, 300],
  registers: [registry],
});

export const indexerReconcileOpenMismatches = new Gauge({
  name: 'indexer_reconcile_open_mismatches',
  help: 'Open voucher mismatches found by the most recent reconciliation pass',
  registers: [registry],
});
indexerReconcileOpenMismatches.set(0);

export function recordEventLatency(ledgerClosedAt: Date, now: number = Date.now()): void {
  const seconds = Math.max(0, (now - ledgerClosedAt.getTime()) / 1000);
  indexerEventLatency.observe(seconds);
}

export const httpRequests = new Counter({
  name: 'http_requests_total',
  help: 'HTTP requests handled',
  labelNames: ['method', 'route', 'status_code'],
  registers: [registry],
});

export const apiKeyRequests = new Counter({
  name: 'api_key_requests_total',
  help: 'HTTP requests handled by API key identity',
  labelNames: ['api_key_id'],
  registers: [registry],
});

export const httpDuration = new Histogram({
  name: 'http_request_duration_seconds',
  help: 'HTTP request duration in seconds',
  labelNames: ['method', 'route', 'status_code'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5],
  registers: [registry],
});

/**
 * Open `GET /stream` connections in this process.
 *
 * A stream is held open rather than served and returned, so it costs a socket
 * for as long as the client is watching. This is the series that shows the
 * instance approaching `SSE_MAX_CONNECTIONS`, at which point new viewers get
 * a 503 instead of a queue.
 */
export const streamConnections = new Gauge({
  name: 'stream_connections',
  help: 'Server-sent event streams currently open in this process',
  registers: [registry],
});
streamConnections.set(0);

/** SSE data frames written to clients in this process. */
export const streamMessagesSent = new Counter({
  name: 'stream_messages_sent_total',
  help: 'Server-sent event data frames written to connected clients',
  registers: [registry],
});
streamMessagesSent.inc(0);

/**
 * SSE clients disconnected because their socket stopped draining frames.
 * These clients reconnect and recover through the JSON routes or replay.
 */
export const streamSlowConsumerDrops = new Counter({
  name: 'stream_slow_consumer_drops_total',
  help: 'Server-sent event clients dropped for not draining their socket',
  registers: [registry],
});
streamSlowConsumerDrops.inc(0);

/** Reconnects that presented a Last-Event-ID cursor to resume a stream. */
export const streamReconnects = new Counter({
  name: 'stream_reconnects_total',
  help: 'Server-sent event connections that resumed from a Last-Event-ID',
  registers: [registry],
});
streamReconnects.inc(0);

/**
 * Webhook outbox backlog, as last measured by the delivery loop.
 *
 * `webhook_deliveries_pending` is the number of rows neither delivered nor
 * abandoned; a value that does not reach zero means the loop is not
 * draining, which is the same condition `/ready` reports as a stale
 * backlog. `webhook_deliveries_abandoned` counts deliveries given up on:
 * those clinics were never told about a voucher event.
 */
export const webhookDeliveriesPending = new Gauge({
  name: 'webhook_deliveries_pending',
  help: 'Webhook deliveries queued but not yet delivered or abandoned',
  registers: [registry],
});

export const webhookDeliveriesAbandoned = new Gauge({
  name: 'webhook_deliveries_abandoned',
  help: 'Webhook deliveries given up on after retries or a permanent response',
  registers: [registry],
});

/**
 * Per-endpoint circuit breaker state (#265): 0 closed, 1 half-open, 2 open.
 * A value of 2 means deliveries to that endpoint are being held, not lost —
 * the outbox keeps them until one probe succeeds.
 */
export const webhookCircuitState = new Gauge({
  name: 'webhook_circuit_state',
  help: 'Webhook circuit breaker state per endpoint (0 closed, 1 half-open, 2 open)',
  labelNames: ['endpoint'],
  registers: [registry],
});

export const webhookCircuitConsecutiveFailures = new Gauge({
  name: 'webhook_circuit_consecutive_failures',
  help: 'Consecutive failed webhook deliveries per endpoint',
  labelNames: ['endpoint'],
  registers: [registry],
});

/** Delivery attempts by outcome, using only bounded non-sensitive labels. */
export const webhookDeliveriesTotal = new Counter({
  name: 'webhook_deliveries_total',
  help: 'Webhook HTTP delivery attempts by outcome',
  labelNames: ['endpoint', 'outcome'],
  registers: [registry],
});

/** Wall-clock duration of webhook HTTP attempts, including failed requests. */
export const webhookDeliveryDuration = new Histogram({
  name: 'webhook_delivery_duration_seconds',
  help: 'Webhook HTTP delivery attempt duration in seconds',
  labelNames: ['endpoint', 'outcome'],
  buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30],
  registers: [registry],
});
