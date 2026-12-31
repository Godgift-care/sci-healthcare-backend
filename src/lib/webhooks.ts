import { createHash, randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import type { Span } from '@opentelemetry/api';
import type { FastifyBaseLogger } from 'fastify';

import { prisma } from '../db.js';
import {
  env,
  WEBHOOK_ALLOW_PRIVATE,
  WEBHOOK_ENDPOINTS,
  WEBHOOK_SECRETS,
  type WebhookEndpoint,
} from '../env.js';
import {
  webhookCircuitConsecutiveFailures,
  webhookCircuitState,
  webhookDeliveriesAbandoned,
  webhookDeliveriesPending,
  webhookDeliveriesTotal,
  webhookDeliveryDuration,
} from './metrics.js';
import { assertSafeDestination, UnsafeDestinationError, type ResolveHost } from './url-safety.js';
import { signWebhook, WEBHOOK_SIGNATURE_HEADER } from './webhook-signature.js';
import {
  DEFAULT_WEBHOOK_BACKOFF_STRATEGY,
  DEFAULT_WEBHOOK_BASE_BACKOFF_MS,
  DEFAULT_WEBHOOK_MAX_ATTEMPTS,
  DEFAULT_WEBHOOK_MAX_BACKOFF_MS,
  DEFAULT_WEBHOOK_RETRY,
  retryDelayMs,
  type WebhookBackoffStrategy,
  type WebhookRetryPolicy,
} from './webhook-retry.js';
import { isTracingEnabled, traceContextHeaders, withSpan } from '../tracing.js';
import { activeSubscriptionEndpoints } from './webhook-subscriptions.js';

export { signWebhook, WEBHOOK_SIGNATURE_HEADER } from './webhook-signature.js';

export type { WebhookBackoffStrategy, WebhookRetryPolicy } from './webhook-retry.js';
export { retryDelayMs } from './webhook-retry.js';

/**
 * Signed webhook notifications for voucher, clinic and service events.
 *
 * The API is read-only and has no accounts, so endpoints are configured by
 * the operator (`WEBHOOK_URLS`) rather than self-registered. Each delivery is
 * signed with HMAC-SHA256 under `WEBHOOK_SECRET` over the exact request body,
 * which lets a receiver prove the payload came from this service.
 *
 * Delivery is decoupled from indexing through the `WebhookDelivery` outbox:
 * a clinic with a slow or unreachable endpoint must never stall the cursor.
 */

/**
 * Stable id of one delivery target (`WebhookDelivery.id`). It is created once
 * per event and endpoint and never changes across retries, so a receiver can
 * store it and ignore a second POST with the same value (#261).
 */
export const WEBHOOK_DELIVERY_ID_HEADER = 'x-sci-delivery';

/** 1-based number of this attempt, sent as `x-sci-attempt` (#261). */
export const WEBHOOK_ATTEMPT_HEADER = 'x-sci-attempt';

/** Give up after this many failed attempts. */
export const WEBHOOK_MAX_ATTEMPTS = DEFAULT_WEBHOOK_MAX_ATTEMPTS;
/** First retry delay; doubles per attempt. */
export const WEBHOOK_BASE_BACKOFF_MS = DEFAULT_WEBHOOK_BASE_BACKOFF_MS;
/** Ceiling on the retry delay. */
export const WEBHOOK_MAX_BACKOFF_MS = DEFAULT_WEBHOOK_MAX_BACKOFF_MS;
/** Default strategy for endpoints that do not configure one. */
export const WEBHOOK_BACKOFF_STRATEGY = DEFAULT_WEBHOOK_BACKOFF_STRATEGY;
/** How often the delivery loop looks for due rows. */
export const WEBHOOK_DELIVERY_INTERVAL_MS = 5_000;

/**
 * Consecutive failed deliveries against one endpoint before the breaker
 * opens. A single 500 is a retry, not an outage, so the default waits for a
 * short streak before every delivery to that endpoint is held.
 */
export const WEBHOOK_BREAKER_FAILURE_THRESHOLD = 5;
/** How long a tripped endpoint is left alone before one probe is allowed. */
export const WEBHOOK_BREAKER_COOLDOWN_MS = 30_000;

/** Event names emitted for registry and service changes (#266). */
export const PROVIDER_REGISTERED_EVENT = 'provider.registered';
export const PROVIDER_STATUS_CHANGED_EVENT = 'provider.status_changed';
export const SERVICE_PRICE_CHANGED_EVENT = 'service.price_changed';

/**
 * The event a receiver is told about. There is deliberately no beneficiary
 * reference here: the payload must not carry anything that could identify a
 * patient, even though the reference is itself opaque. The same rule applies
 * to every downstream channel (for example the email notifier in
 * `examples/email-notifier/`), which must never forward beneficiary references.
 */
export type VoucherWebhookEvent = {
  /**
   * On-chain event id, used only to make the outbox write idempotent: a replay
   * of the same event reuses its delivery rows instead of notifying twice.
   */
  eventId?: string;
  /** Contract event name, e.g. `voucher_settled`. */
  event: string;
  voucherId: string;
  /** Resulting voucher status, e.g. `Settled`. */
  status: string;
  txHash?: string | null;
  ledger: number;
  /**
   * Clinic the voucher belongs to, used only to decide which endpoints are
   * told about the event. It is deliberately not part of the payload.
   */
  provider?: string | null;
};

/** A clinic was registered, or its registry status changed. */
export type ProviderWebhookEvent = {
  /** On-chain event id, used to make a replay reuse the same outbox rows. */
  eventId?: string;
  event: typeof PROVIDER_REGISTERED_EVENT | typeof PROVIDER_STATUS_CHANGED_EVENT;
  provider: string;
  /** Resulting registry status, e.g. `Active`. */
  status: string;
  txHash?: string | null;
  ledger: number;
};

/** A clinic's service price changed (including the first listing). */
export type ServicePriceWebhookEvent = {
  /** On-chain event id, used to make a replay reuse the same outbox rows. */
  eventId?: string;
  event: typeof SERVICE_PRICE_CHANGED_EVENT;
  provider: string;
  serviceCode: number;
  /** New price in exact base units, as the decimal string the API uses. */
  price: string;
  txHash?: string | null;
  ledger: number;
};

/** Everything the outbox can hold. */
export type WebhookEvent = VoucherWebhookEvent | ProviderWebhookEvent | ServicePriceWebhookEvent;

/**
 * The exact object that is serialised, signed and posted.
 *
 * Voucher payloads are unchanged by #266: a receiver that only understands
 * voucher events sees exactly the body it saw before clinic events existed.
 */
export function webhookPayload(event: WebhookEvent): Record<string, unknown> {
  if ('voucherId' in event) {
    return {
      event: event.event,
      voucherId: event.voucherId,
      status: event.status,
      // Omitted, not null, when the RPC did not report a hash.
      ...(event.txHash ? { txHash: event.txHash } : {}),
      ledger: event.ledger,
    };
  }
  if ('serviceCode' in event) {
    return {
      event: event.event,
      provider: event.provider,
      serviceCode: event.serviceCode,
      price: event.price,
      ...(event.txHash ? { txHash: event.txHash } : {}),
      ledger: event.ledger,
    };
  }
  return {
    event: event.event,
    provider: event.provider,
    status: event.status,
    ...(event.txHash ? { txHash: event.txHash } : {}),
    ledger: event.ledger,
  };
}

/**
 * The outbox row for one endpoint. Columns mirror the payload for triage;
 * the stored `payload` stays the source of truth for what is sent.
 */
function deliveryRow(url: string, event: WebhookEvent): Prisma.WebhookDeliveryCreateManyInput {
  const common = {
    id: randomUUID(),
    url,
    event: event.event,
    ledger: event.ledger,
    txHash: event.txHash ?? null,
    payload: JSON.stringify(webhookPayload(event)),
    nextAttemptAt: new Date(),
  };
  if ('voucherId' in event) {
    return { ...common, voucherId: event.voucherId, status: event.status };
  }
  if ('serviceCode' in event) {
    return {
      ...common,
      provider: event.provider,
      serviceCode: event.serviceCode,
      status: null,
    };
  }
  return { ...common, provider: event.provider, status: event.status };
}

/**
 * Public view of one configured subscription, with secrets removed (#444).
 *
 * `endpoint` is origin and path only, so a credential embedded in a query
 * string never reaches an API response. The filters are exactly what the
 * outbox applies before writing a delivery row.
 */
export type WebhookSubscriptionSummary = {
  endpoint: string;
  events: string[] | null;
  provider: string | null;
  /** Number of signing keys configured for this endpoint, never the keys. */
  secretCount: number;
};

export function webhookSubscriptions(
  endpoints: readonly WebhookEndpoint[] = WEBHOOK_ENDPOINTS,
): WebhookSubscriptionSummary[] {
  return endpoints.map((endpoint) => ({
    endpoint: endpointLabel(endpoint.url),
    events: endpoint.events === null ? null : [...endpoint.events],
    provider: endpoint.provider,
    secretCount: endpoint.secrets.length,
  }));
}

/**
 * The `x-sci-signature` value for `body`: one digest per key, in order.
 *
 * A receiver compares the digest made with its own key against any entry in
 * the list, so during a rotation both the old and the new receiver accept
 * the same delivery (#262).
 */
export function webhookSignatureHeader(body: string, secrets: readonly string[]): string {
  return secrets.map((secret) => signWebhook(body, secret)).join(', ');
}

/**
 * Whether one endpoint asked for this event.
 *
 * `events` and `provider` are both optional filters: null means "everything".
 */
export function endpointWantsEvent(
  endpoint: Pick<WebhookEndpoint, 'events' | 'provider'>,
  event: { event: string; provider?: string | null },
): boolean {
  if (endpoint.events !== null && !endpoint.events.includes(event.event)) return false;
  if (endpoint.provider !== null && endpoint.provider !== (event.provider ?? null)) return false;
  return true;
}

/**
 * Stable id for the outbox row of one event at one endpoint (#463).
 *
 * A replay of the same on-chain event must not queue a second notification,
 * so the row id is derived from the event id and the endpoint URL rather
 * than generated randomly. The value keeps the UUID shape receivers already
 * see in `x-sci-delivery`, and a retry of the row reuses it unchanged.
 *
 * `randomUUID()` remains the fallback for callers that have no event id
 * (hand-written tests and tooling), which keeps their behaviour unchanged.
 */
export function deliveryId(eventId: string, url: string): string {
  const hex = createHash('sha256').update(`${eventId}\n${url}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Queues one delivery per configured endpoint, inside `tx`.
 *
 * Running inside the caller's transaction is the whole point: if the
 * projection that produced the event rolls back, so does the notification.
 * A receiver can therefore trust that everything it is told about is in the
 * read model.
 *
 * An event with an `eventId` is queued idempotently: each row is upserted on
 * its deterministic id, so replaying the same event leaves the outbox exactly
 * as it was instead of notifying a receiver twice (#463).
 */
export async function enqueueWebhook(
  tx: Prisma.TransactionClient,
  event: WebhookEvent,
  endpoints?: readonly WebhookEndpoint[],
): Promise<void> {
  // Operators configure endpoints with environment variables; the management
  // UI adds active subscriptions in the database. Explicit endpoints (tests)
  // replace both so a test stays isolated from rows other files created.
  const targetsAll = endpoints ?? [
    ...WEBHOOK_ENDPOINTS,
    ...(await activeSubscriptionEndpoints(tx)),
  ];
  // A filtered-out event produces no row at all: an endpoint that asked for
  // one clinic's `voucher_settled` does not get a row it will never be sent.
  const targets = targetsAll.filter((endpoint) => endpointWantsEvent(endpoint, event));
  if (targets.length === 0) return;
  for (const endpoint of targets) {
    const row = deliveryRow(endpoint.url, event);
    if (event.eventId === undefined) {
      await tx.webhookDelivery.create({ data: row });
      continue;
    }
    // Upsert on the id derived from the event, so a replay is a no-op (#463).
    // createMany cannot skip duplicates on SQLite.
    const id = deliveryId(event.eventId, endpoint.url);
    await tx.webhookDelivery.upsert({
      where: { id },
      create: { ...row, id },
      update: {},
    });
  }
}

/** Backoff in milliseconds for the given attempt count. Defaults to exponential. */
export function backoffMs(
  attempt: number,
  base = WEBHOOK_BASE_BACKOFF_MS,
  max = WEBHOOK_MAX_BACKOFF_MS,
  strategy: WebhookBackoffStrategy = WEBHOOK_BACKOFF_STRATEGY,
): number {
  if (strategy === 'exponential') {
    const exponent = Math.max(0, attempt - 1);
    return Math.min(base * 2 ** exponent, max);
  }
  return retryDelayMs(attempt, { strategy, baseMs: base, maxMs: max });
}

/**
 * An endpoint with its secret or token stripped: origin and path only.
 *
 * Used for span attributes and metric labels. A `WEBHOOK_URLS` entry may
 * carry a credential in its query string, and neither telemetry nor `/ready`
 * should copy it anywhere.
 */
export function endpointLabel(url: string): string {
  try {
    const parsed = new URL(url);
    return `${parsed.origin}${parsed.pathname}`;
  } catch {
    return '<invalid-url>';
  }
}

export type WebhookCircuitState = 'closed' | 'open' | 'half-open';

export type WebhookCircuitStatus = {
  /** Origin and path only; never the query string. */
  endpoint: string;
  state: WebhookCircuitState;
  consecutiveFailures: number;
  /** When the breaker opened, or null while it is closed. */
  openedAt: string | null;
};

type BreakerEntry = {
  failures: number;
  /** Epoch ms when the breaker opened, or null while closed. */
  openedAt: number | null;
  /** True while the single post-cooldown probe is on the wire. */
  probing: boolean;
};

/**
 * Per-endpoint circuit breaker (#265).
 *
 * The dispatcher opens a breaker after `failureThreshold` consecutive failed
 * deliveries to one endpoint and then stops contacting it entirely: the
 * outbox stays queued, the attempts counter is not advanced, and other
 * endpoints keep being delivered. After `cooldownMs` one probe is allowed
 * through; a success closes the breaker and the held rows go out in their
 * original order, a failure opens it again for another cooldown.
 *
 * This is in-memory by design. The outbox already survives a restart, and a
 * fresh process starting closed is correct: it has not seen failures yet and
 * its first delivery to a dead endpoint is the observation it needs.
 */
export class WebhookCircuit {
  private readonly entries = new Map<string, BreakerEntry>();

  constructor(
    private readonly failureThreshold: number = WEBHOOK_BREAKER_FAILURE_THRESHOLD,
    private readonly cooldownMs: number = WEBHOOK_BREAKER_COOLDOWN_MS,
    private readonly now: () => number = Date.now,
  ) {}

  private entry(url: string): BreakerEntry {
    let entry = this.entries.get(url);
    if (!entry) {
      entry = { failures: 0, openedAt: null, probing: false };
      this.entries.set(url, entry);
    }
    return entry;
  }

  /** The state right now, without changing it. */
  state(url: string): WebhookCircuitState {
    const entry = this.entries.get(url);
    if (!entry || entry.openedAt === null) return 'closed';
    return this.now() - entry.openedAt >= this.cooldownMs ? 'half-open' : 'open';
  }

  /**
   * Whether a request may be sent. In half-open state exactly one call is
   * admitted — the probe — and the rest are held until its outcome is known.
   */
  admit(url: string): boolean {
    const state = this.state(url);
    if (state === 'closed') return true;
    if (state === 'open') return false;
    const entry = this.entry(url);
    if (entry.probing) return false;
    entry.probing = true;
    return true;
  }

  /**
   * Endpoints that must not be selected at all right now. Filtering them out
   * of the batch, rather than fetching and skipping their rows, is what keeps
   * a large held backlog from crowding other endpoints out of a 50-row cycle.
   */
  blockedUrls(): string[] {
    return [...this.entries.keys()].filter((url) => this.state(url) === 'open');
  }

  /** A deliverable response, including a permanent 4xx: the endpoint is up. */
  recordSuccess(url: string): void {
    const entry = this.entry(url);
    entry.failures = 0;
    entry.openedAt = null;
    entry.probing = false;
    this.publish(url, entry);
  }

  recordFailure(url: string): void {
    const entry = this.entry(url);
    entry.failures += 1;
    // A failed probe re-opens immediately, even below the threshold: the
    // cooldown has already been spent proving the endpoint is still down.
    if (entry.probing || entry.failures >= this.failureThreshold) {
      entry.openedAt = this.now();
      entry.probing = false;
    }
    this.publish(url, entry);
  }

  private publish(url: string, entry: BreakerEntry): void {
    const endpoint = endpointLabel(url);
    const state = this.state(url);
    webhookCircuitState.set({ endpoint }, state === 'open' ? 2 : state === 'half-open' ? 1 : 0);
    webhookCircuitConsecutiveFailures.set({ endpoint }, entry.failures);
  }

  /** Every endpoint the circuit has seen, for `/ready` and tests. */
  snapshot(): WebhookCircuitStatus[] {
    return [...this.entries].map(([url, entry]) => ({
      endpoint: endpointLabel(url),
      state: this.state(url),
      consecutiveFailures: entry.failures,
      openedAt: entry.openedAt === null ? null : new Date(entry.openedAt).toISOString(),
    }));
  }

  /** Forgets every breaker. Used by tests that share the module singleton. */
  reset(): void {
    this.entries.clear();
  }
}

/** The breaker set the dispatcher and `/ready` share in a running process. */
export const webhookCircuit = new WebhookCircuit();

/** Breaker states as `/ready` reports them. */
export function webhookCircuitSnapshot(): WebhookCircuitStatus[] {
  return webhookCircuit.snapshot();
}

/**
 * Outbox backlog, as reported by `/ready` and by the gauges on `/metrics`.
 *
 * These are the deliveries a clinic is still waiting on, in the one place an
 * operator already watches. Counting rows rather than reading payloads keeps
 * this free of anything patient-linked.
 */
export type WebhookBacklog = {
  /** Queued rows that are neither delivered nor abandoned. */
  pending: number;
  /** Pending rows older than `READY_WEBHOOK_MAX_AGE_MS`. */
  stale: number;
  /** Rows given up on: retries exhausted, or a permanent 4xx response. */
  abandoned: number;
  /** Age in seconds of the oldest pending row, or null when none is queued. */
  oldestPendingAgeSeconds: number | null;
};

/**
 * Reads the outbox backlog and publishes it to the webhook gauges.
 *
 * The gauge update lives here so `/ready` and the delivery loop cannot
 * report different numbers for the same table: both call this function. A
 * row that stayed pending past the threshold means the loop is not running
 * or cannot reach the database, because every retry of a reachable endpoint
 * resolves inside the backoff ceiling.
 */
export async function webhookBacklog(now: Date = new Date()): Promise<WebhookBacklog> {
  const staleBefore = new Date(now.getTime() - env.READY_WEBHOOK_MAX_AGE_MS);
  const pendingWhere = { deliveredAt: null, abandonedAt: null };

  const [pending, stale, abandoned, oldest] = await Promise.all([
    prisma.webhookDelivery.count({ where: pendingWhere }),
    prisma.webhookDelivery.count({ where: { ...pendingWhere, createdAt: { lt: staleBefore } } }),
    prisma.webhookDelivery.count({ where: { abandonedAt: { not: null } } }),
    prisma.webhookDelivery.findFirst({
      where: pendingWhere,
      orderBy: { createdAt: 'asc' },
      select: { createdAt: true },
    }),
  ]);

  webhookDeliveriesPending.set(pending);
  webhookDeliveriesAbandoned.set(abandoned);

  return {
    pending,
    stale,
    abandoned,
    oldestPendingAgeSeconds: oldest
      ? Math.max(0, Math.floor((now.getTime() - oldest.createdAt.getTime()) / 1000))
      : null,
  };
}

/** One failure-reason bucket in the delivery analytics response (#445). */
export type WebhookFailureReason = {
  reason: string;
  count: number;
};

/** Per-subscription delivery analytics for the dashboard API (#445). */
export type WebhookSubscriptionStats = {
  /** Origin and path only; never a query string or secret. */
  endpoint: string;
  /** Event filter, or null when this subscription receives every event. */
  events: string[] | null;
  /** Clinic filter, or null when this subscription receives every clinic. */
  provider: string | null;
  /** Delivery rows created in the reporting window. */
  total: number;
  delivered: number;
  pending: number;
  abandoned: number;
  /** Sum of `attempts` across the rows, including retries. */
  attempts: number;
  /** Delivered divided by completed (delivered + abandoned), 0..1; null when none completed. */
  successRate: number | null;
  /** Mean latency of attempts with a recorded duration, in milliseconds. */
  averageLatencyMs: number | null;
  /** Non-delivered rows grouped by their last error, most common first. */
  failureReasons: WebhookFailureReason[];
};

export type WebhookDeliveryStats = {
  enabled: boolean;
  windowDays: number;
  since: string;
  subscriptions: WebhookSubscriptionStats[];
};

export type WebhookDeliveryStatsOptions = {
  /** Reporting window in days, clamped to 1..365. Defaults to 7. */
  days?: number;
  now?: Date;
  endpoints?: readonly WebhookEndpoint[];
};

/** Removes URL credentials and caps length before a failure reason is served. */
function sanitizeFailureReason(error: string): string {
  const bounded = error.replace(/https?:\/\/\S+/gi, '<url>').slice(0, 120);
  return bounded === '' ? 'unknown_error' : bounded;
}

/**
 * Aggregates the outbox into per-subscription analytics for `GET /webhooks/stats`.
 *
 * Rows are grouped by endpoint label, and every configured subscription gets a
 * row even when it has no traffic in the window so a dashboard can show zero
 * success rates instead of an absent subscription. The aggregation runs in
 * memory over rows in the window: the outbox retention keeps that bounded,
 * and it avoids engine-specific SQL for success rate and failure buckets.
 */
export async function webhookDeliveryStats(
  opts: WebhookDeliveryStatsOptions = {},
): Promise<WebhookDeliveryStats> {
  const now = opts.now ?? new Date();
  const windowDays = Math.min(365, Math.max(1, Math.trunc(opts.days ?? 7)));
  const since = new Date(now.getTime() - windowDays * 24 * 60 * 60 * 1000);
  const endpoints = opts.endpoints ?? WEBHOOK_ENDPOINTS;
  const rows = await prisma.webhookDelivery.findMany({
    where: { createdAt: { gte: since } },
    select: {
      url: true,
      deliveredAt: true,
      abandonedAt: true,
      attempts: true,
      latencyMs: true,
      statusCode: true,
      lastError: true,
    },
  });

  type Accumulator = {
    endpoint: string;
    events: string[] | null;
    provider: string | null;
    total: number;
    delivered: number;
    pending: number;
    abandoned: number;
    attempts: number;
    latencySum: number;
    latencyCount: number;
    failures: Map<string, number>;
  };

  const byEndpoint = new Map<string, Accumulator>();
  const accumulator = (url: string): Accumulator => {
    const id = endpointLabel(url);
    let entry = byEndpoint.get(id);
    if (!entry) {
      const configured = endpoints.find((candidate) => candidate.url === url);
      entry = {
        endpoint: id,
        events: configured?.events == null ? null : [...configured.events],
        provider: configured?.provider ?? null,
        total: 0,
        delivered: 0,
        pending: 0,
        abandoned: 0,
        attempts: 0,
        latencySum: 0,
        latencyCount: 0,
        failures: new Map(),
      };
      byEndpoint.set(id, entry);
    }
    return entry;
  };

  for (const endpoint of endpoints) accumulator(endpoint.url);

  for (const row of rows) {
    const entry = accumulator(row.url);
    entry.total += 1;
    entry.attempts += row.attempts;
    if (row.deliveredAt !== null) entry.delivered += 1;
    else if (row.abandonedAt !== null) entry.abandoned += 1;
    else entry.pending += 1;
    if (row.latencyMs !== null) {
      entry.latencySum += row.latencyMs;
      entry.latencyCount += 1;
    }
    if (row.deliveredAt === null) {
      const reason =
        row.lastError !== null
          ? sanitizeFailureReason(row.lastError)
          : row.statusCode !== null
            ? `HTTP ${row.statusCode}`
            : 'not delivered';
      entry.failures.set(reason, (entry.failures.get(reason) ?? 0) + 1);
    }
  }

  const subscriptions: WebhookSubscriptionStats[] = [...byEndpoint.values()]
    .sort((a, b) => a.endpoint.localeCompare(b.endpoint))
    .map((entry) => {
      const completed = entry.delivered + entry.abandoned;
      return {
        endpoint: entry.endpoint,
        events: entry.events,
        provider: entry.provider,
        total: entry.total,
        delivered: entry.delivered,
        pending: entry.pending,
        abandoned: entry.abandoned,
        attempts: entry.attempts,
        successRate: completed > 0 ? Number((entry.delivered / completed).toFixed(4)) : null,
        averageLatencyMs:
          entry.latencyCount > 0 ? Math.round(entry.latencySum / entry.latencyCount) : null,
        failureReasons: [...entry.failures.entries()]
          .map(([reason, count]) => ({ reason, count }))
          .sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
      };
    });

  return {
    enabled: endpoints.length > 0,
    windowDays,
    since: since.toISOString(),
    subscriptions,
  };
}

/** One dead-letter row returned by `GET /webhooks/deliveries/failed` (#446). */
export type FailedWebhookDelivery = {
  id: string;
  endpoint: string;
  event: string;
  voucherId: string | null;
  provider: string | null;
  serviceCode: number | null;
  status: string | null;
  ledger: number;
  attempts: number;
  lastError: string | null;
  statusCode: number | null;
  latencyMs: number | null;
  payload: unknown;
  createdAt: string;
  abandonedAt: string | null;
  nextAttemptAt: string;
};

export type FailedWebhookDeliveries = {
  total: number;
  limit: number;
  offset: number;
  deliveries: FailedWebhookDelivery[];
};

/** Lists abandoned (dead-letter) deliveries, newest failure first. */
export async function listFailedWebhookDeliveries(
  opts: { limit?: number; offset?: number } = {},
): Promise<FailedWebhookDeliveries> {
  const limit = Math.min(100, Math.max(1, Math.trunc(opts.limit ?? 50)));
  const offset = Math.max(0, Math.trunc(opts.offset ?? 0));
  const where = { abandonedAt: { not: null } };
  const [total, rows] = await Promise.all([
    prisma.webhookDelivery.count({ where }),
    prisma.webhookDelivery.findMany({
      where,
      orderBy: [{ abandonedAt: 'desc' }, { id: 'asc' }],
      take: limit,
      skip: offset,
    }),
  ]);

  return {
    total,
    limit,
    offset,
    deliveries: rows.map((row) => ({
      id: row.id,
      endpoint: endpointLabel(row.url),
      event: row.event,
      voucherId: row.voucherId,
      provider: row.provider,
      serviceCode: row.serviceCode,
      status: row.status,
      ledger: row.ledger,
      attempts: row.attempts,
      lastError: row.lastError,
      statusCode: row.statusCode,
      latencyMs: row.latencyMs,
      payload: parseStoredPayload(row.payload),
      createdAt: row.createdAt.toISOString(),
      abandonedAt: row.abandonedAt === null ? null : row.abandonedAt.toISOString(),
      nextAttemptAt: row.nextAttemptAt.toISOString(),
    })),
  };
}

function parseStoredPayload(payload: string): unknown {
  try {
    return JSON.parse(payload);
  } catch {
    return null;
  }
}

export type RetryWebhookDeliveryResult =
  | { status: 'queued'; id: string; nextAttemptAt: string }
  | { status: 'not_found' }
  | { status: 'not_failed' };

/**
 * Requeues one abandoned delivery for another attempt (#446).
 *
 * The state transition is a single conditional UPDATE (`abandonedAt != null`),
 * so two concurrent retry clicks cannot both succeed: the first clears
 * `abandonedAt` and resets the attempt counter, and the second matches no row
 * and gets `not_failed`. The dispatcher then picks the row up on its next
 * pass, keeping manual retries on the same signed outbox path as every other
 * delivery.
 */
export async function retryFailedWebhookDelivery(
  id: string,
  now: Date = new Date(),
): Promise<RetryWebhookDeliveryResult> {
  const nextAttemptAt = now;
  const updated = await prisma.webhookDelivery.updateMany({
    where: { id, abandonedAt: { not: null }, deliveredAt: null },
    data: {
      abandonedAt: null,
      nextAttemptAt,
      attempts: 0,
      lastError: null,
      latencyMs: null,
      statusCode: null,
    },
  });
  if (updated.count === 1) {
    return { status: 'queued', id, nextAttemptAt: nextAttemptAt.toISOString() };
  }
  const row = await prisma.webhookDelivery.findUnique({ where: { id }, select: { id: true } });
  return row === null ? { status: 'not_found' } : { status: 'not_failed' };
}

type OutboxRow = {
  id: string;
  url: string;
  event: string;
  voucherId: string | null;
  provider: string | null;
  payload: string;
  attempts: number;
};

export type WebhookDispatcherOptions = {
  /** Overridable for tests; defaults to the configured endpoints. */
  endpoints?: readonly WebhookEndpoint[];
  /** URL-only shorthand for the simple case; overridden by `endpoints`. */
  urls?: readonly string[];
  /** Overridable for tests; defaults to every configured key, newest first. */
  secrets?: readonly string[];
  /** Single-key shorthand, kept for existing callers and tests. */
  secret?: string;
  /** Overridable for tests; defaults to the global `fetch`. */
  fetchImpl?: typeof fetch;
  /** Overridable for tests; defaults to the shared process breaker set. */
  circuit?: WebhookCircuit;
  intervalMs?: number;
  maxAttempts?: number;
  baseBackoffMs?: number;
  maxBackoffMs?: number;
  /** Default backoff strategy when the endpoint does not set one (#443). */
  backoffStrategy?: WebhookBackoffStrategy;
  batchSize?: number;
  concurrency?: number;
  now?: () => Date;
  /** Allow loopback/private destinations; defaults to WEBHOOK_ALLOW_PRIVATE. */
  allowPrivate?: boolean;
  /** Resolver seam for tests. */
  resolveHost?: ResolveHost;
};

/**
 * Delivers outbox rows on its own loop.
 *
 * This is intentionally separate from the indexer: a hundred failed
 * deliveries must not slow a single ledger, and a backed-off endpoint must
 * not hold the cursor.
 */
export class WebhookDispatcher {
  private timer: NodeJS.Timeout | null = null;
  private stopped = false;
  private delivering = false;
  private refreshingBacklog = false;

  private readonly endpoints: readonly WebhookEndpoint[];
  private readonly secrets: readonly string[];
  private readonly fetchImpl: typeof fetch;
  private readonly circuit: WebhookCircuit;
  private readonly intervalMs: number;
  private readonly maxAttempts: number;
  private readonly baseBackoffMs: number;
  private readonly maxBackoffMs: number;
  private readonly defaultRetry: WebhookRetryPolicy;
  private readonly batchSize: number;
  private readonly concurrency: number;
  private readonly now: () => Date;
  private readonly allowPrivate: boolean;
  private readonly resolveHost: ResolveHost | undefined;

  private get urls(): readonly string[] {
    return this.endpoints.map((endpoint) => endpoint.url);
  }

  constructor(
    private readonly log: FastifyBaseLogger,
    opts: WebhookDispatcherOptions = {},
  ) {
    const override = opts.secrets ?? (opts.secret !== undefined ? [opts.secret] : null);
    this.secrets = override ?? WEBHOOK_SECRETS;

    if (opts.endpoints !== undefined) {
      this.endpoints = opts.endpoints;
    } else {
      const urls = opts.urls ?? WEBHOOK_ENDPOINTS.map((endpoint) => endpoint.url);
      this.endpoints = urls.map((url) => {
        const configured = WEBHOOK_ENDPOINTS.find((endpoint) => endpoint.url === url);
        // An explicit `secrets`/`secret` option replaces the environment's
        // global keys (tests rely on this); configured filters are kept.
        if (configured !== undefined && override === null) return configured;
        return {
          url,
          secrets: this.secrets,
          events: configured?.events ?? null,
          provider: configured?.provider ?? null,
          ...(configured?.retry ? { retry: configured.retry } : {}),
        };
      });
    }
    this.fetchImpl = opts.fetchImpl ?? fetch;
    this.circuit = opts.circuit ?? webhookCircuit;
    this.intervalMs = opts.intervalMs ?? WEBHOOK_DELIVERY_INTERVAL_MS;
    this.maxAttempts = opts.maxAttempts ?? WEBHOOK_MAX_ATTEMPTS;
    this.baseBackoffMs = opts.baseBackoffMs ?? WEBHOOK_BASE_BACKOFF_MS;
    this.maxBackoffMs = opts.maxBackoffMs ?? WEBHOOK_MAX_BACKOFF_MS;
    this.defaultRetry = {
      maxAttempts: this.maxAttempts,
      strategy: opts.backoffStrategy ?? DEFAULT_WEBHOOK_RETRY.strategy,
      baseMs: this.baseBackoffMs,
      maxMs: this.maxBackoffMs,
    };
    this.batchSize = opts.batchSize ?? env.WEBHOOK_DELIVERY_BATCH_SIZE;
    this.concurrency = opts.concurrency ?? env.WEBHOOK_DELIVERY_CONCURRENCY;
    this.now = opts.now ?? (() => new Date());
    this.allowPrivate = opts.allowPrivate ?? WEBHOOK_ALLOW_PRIVATE;
    this.resolveHost = opts.resolveHost;
  }

  get enabled(): boolean {
    return this.endpoints.length > 0 && this.secrets.length > 0;
  }

  /**
   * Keys for one row: its endpoint's own key(s) when configured, otherwise
   * the global list. A row whose URL is no longer configured still gets a
   * signature rather than an unsigned request.
   */
  private async secretsFor(url: string): Promise<readonly string[]> {
    const endpoint = this.endpoints.find((candidate) => candidate.url === url);
    if (endpoint !== undefined && endpoint.secrets.length > 0) return endpoint.secrets;
    // A subscription managed through the UI can exist without a matching
    // environment entry; its own key signs rows addressed to it.
    if (endpoint === undefined) {
      const subscription = await prisma.webhookSubscription.findUnique({ where: { url } });
      if (subscription?.secret) return [subscription.secret];
    }
    return this.secrets;
  }

  /** Retry policy for one endpoint; the subscription's policy wins over defaults. */
  retryPolicyFor(url: string): WebhookRetryPolicy {
    const endpoint = this.endpoints.find((candidate) => candidate.url === url);
    return endpoint?.retry ?? this.defaultRetry;
  }

  start(): void {
    if (!this.enabled) {
      this.log.info('webhooks disabled; no endpoints configured');
      return;
    }
    this.log.info({ endpoints: this.endpoints.length }, 'webhook delivery started');
    this.schedule();
  }

  stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    return Promise.resolve();
  }

  private schedule(): void {
    if (this.stopped) return;
    this.timer = setTimeout(() => {
      void this.cycle();
    }, this.intervalMs);
    // The API server or the indexer loop is what keeps the process alive;
    // the delivery loop must never be the only reason it cannot exit.
    this.timer.unref();
  }

  private async cycle(): Promise<void> {
    if (this.stopped) return;
    try {
      await this.deliverPending();
      // Refresh the gauges even when nothing was due, so `/metrics` reflects
      // the outbox rather than only the cycles that happened to deliver.
      // Deliberately not awaited: a slow count must not delay the next
      // delivery, and an unreadable count is a metrics problem rather than a
      // failed delivery cycle. One refresh in flight at a time keeps a slow
      // database from queueing one query per interval.
      if (!this.refreshingBacklog) {
        this.refreshingBacklog = true;
        void webhookBacklog(this.now())
          .catch((err: unknown) => {
            this.log.warn({ err }, 'webhook backlog metrics could not be refreshed');
          })
          .finally(() => {
            this.refreshingBacklog = false;
          });
      }
    } catch (err) {
      this.log.error({ err }, 'webhook delivery cycle failed');
    } finally {
      this.schedule();
    }
  }

  /**
   * Attempts every delivery whose backoff has elapsed. Returns how many were
   * delivered, which is what tests assert on.
   */
  async deliverPending(): Promise<number> {
    if (this.delivering) return 0;
    this.delivering = true;
    try {
      // Rows for a tripped endpoint are not even selected, so they cannot
      // consume the batch and starve a healthy endpoint.
      const blocked = this.circuit.blockedUrls();
      const due = await prisma.webhookDelivery.findMany({
        where: {
          deliveredAt: null,
          abandonedAt: null,
          nextAttemptAt: { lte: this.now() },
          ...(blocked.length > 0 ? { url: { notIn: blocked } } : {}),
        },
        // Held rows keep an old `nextAttemptAt`, so they come back before
        // newer traffic and a recovered endpoint drains them oldest-first.
        orderBy: [{ nextAttemptAt: 'asc' }, { createdAt: 'asc' }],
        take: this.batchSize,
      });

      let delivered = 0;
      // The workers share one iterator, so each row is taken exactly once.
      const queue = due.values();
      const worker = async (): Promise<void> => {
        for (const row of queue) {
          // Half-open admits exactly one probe; the rest of this endpoint's
          // rows stay held until that probe reports back.
          if (!this.circuit.admit(row.url)) continue;
          if (await this.attempt(row)) delivered += 1;
        }
      };
      // Settled, not all: `delivering` must stay set until every worker stops.
      const results = await Promise.allSettled(
        Array.from({ length: Math.min(this.concurrency, due.length) }, worker),
      );
      for (const result of results) {
        if (result.status === 'rejected') throw result.reason;
      }
      return delivered;
    } finally {
      this.delivering = false;
    }
  }

  /**
   * Posts one row, inside a `webhook.deliver` span when tracing is on.
   *
   * The span carries the event, attempt and endpoint without its query
   * string, and never the payload: a voucher event is not patient data, but
   * the rule about not copying stored bodies into telemetry is easier to keep
   * than to re-argue per field. W3C `traceparent` (and `tracestate` when one
   * is present) is sent only when the span has a real context, so a receiver
   * can join the delivery to the request or indexer cycle that caused it.
   */
  private async post(row: OutboxRow, attempts: number): Promise<Response> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      [WEBHOOK_SIGNATURE_HEADER]: webhookSignatureHeader(
        row.payload,
        await this.secretsFor(row.url),
      ),
      [WEBHOOK_DELIVERY_ID_HEADER]: row.id,
      [WEBHOOK_ATTEMPT_HEADER]: String(attempts),
    };
    const send = (): Promise<Response> =>
      this.fetchImpl(row.url, {
        method: 'POST',
        headers,
        body: row.payload,
      });

    if (!isTracingEnabled()) return send();

    return withSpan('webhook.deliver', async (span: Span) => {
      span.setAttribute('webhook.event', row.event);
      span.setAttribute('webhook.endpoint', endpointLabel(row.url));
      span.setAttribute('webhook.attempt', attempts);
      Object.assign(headers, traceContextHeaders(span));
      return send();
    });
  }

  private async attempt(row: OutboxRow): Promise<boolean> {
    const attempts = row.attempts + 1;
    let error: string | null = null;
    let retryable = true;
    let statusCode: number | null = null;
    const startedAt = performance.now();
    // Hash the configured endpoint's numeric index, never its URL or credentials.
    const endpointIndex = this.endpoints.findIndex((candidate) => candidate.url === row.url);
    const endpoint =
      endpointIndex < 0
        ? 'unknown'
        : createHash('sha256').update(String(endpointIndex)).digest('hex').slice(0, 8);
    let outcome: 'success' | 'http_error' | 'network_error' = 'network_error';

    // Check the destination first: an endpoint that resolves to a private or
    // loopback address is a misconfiguration, not a transient failure, so it
    // is abandoned instead of retried forever (#264).
    const blocked = await this.destinationError(row.url);

    try {
      if (blocked !== null) {
        error = blocked.message;
        retryable = !blocked.permanent;
        this.circuit.recordFailure(row.url);
        throw new Error(error);
      }

      const res = await this.post(row, attempts);
      statusCode = res.status;
      outcome = res.ok ? 'success' : 'http_error';

      if (res.ok) {
        outcome = 'success';
        this.circuit.recordSuccess(row.url);
        webhookDeliveriesTotal.inc({ endpoint, outcome });
        webhookDeliveryDuration.observe(
          { endpoint, outcome },
          (performance.now() - startedAt) / 1000,
        );
        await prisma.webhookDelivery.update({
          where: { id: row.id },
          data: {
            attempts,
            deliveredAt: this.now(),
            lastError: null,
            latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
            statusCode,
          },
        });
        this.log.info(
          {
            id: row.id,
            url: endpointLabel(row.url),
            event: row.event,
            voucherId: row.voucherId,
            provider: row.provider,
          },
          'webhook delivered',
        );
        return true;
      }

      error = `HTTP ${res.status}`;
      outcome = 'http_error';
      // 4xx other than 408/429 will not get better by retrying.
      retryable = res.status >= 500 || res.status === 408 || res.status === 429;
      // A permanent 4xx still proves the endpoint is reachable, so it must
      // not trip the breaker; the delivery alone is given up on below.
      if (retryable) this.circuit.recordFailure(row.url);
      else this.circuit.recordSuccess(row.url);
    } catch (err) {
      // The blocked path threw to reach this update, but its message is
      // already set and must not be replaced by the generic fetch failure.
      if (error === null) {
        error = (err as Error).message;
        retryable = true;
        this.circuit.recordFailure(row.url);
      }
    } finally {
      webhookDeliveryDuration.observe(
        { endpoint, outcome },
        Math.max(0, (performance.now() - startedAt) / 1000),
      );
      webhookDeliveriesTotal.inc({ endpoint, outcome });
    }

    const policy = this.retryPolicyFor(row.url);
    const abandoned = !retryable || attempts >= policy.maxAttempts;
    await prisma.webhookDelivery.update({
      where: { id: row.id },
      data: {
        attempts,
        lastError: error,
        latencyMs: Math.max(0, Math.round(performance.now() - startedAt)),
        statusCode,
        ...(abandoned
          ? { abandonedAt: this.now() }
          : {
              nextAttemptAt: new Date(this.now().getTime() + retryDelayMs(attempts, policy)),
            }),
      },
    });

    this.log.warn(
      {
        id: row.id,
        url: endpointLabel(row.url),
        attempts,
        error,
        abandoned,
        retryPolicy: policy,
      },
      'webhook delivery failed',
    );
    return false;
  }

  /** Why `url` must not be dialled, or null when it is safe. */
  private async destinationError(
    url: string,
  ): Promise<{ message: string; permanent: boolean } | null> {
    try {
      await assertSafeDestination(url, {
        allowPrivate: this.allowPrivate,
        ...(this.resolveHost ? { resolve: this.resolveHost } : {}),
      });
      return null;
    } catch (err) {
      return {
        message: (err as Error).message,
        // Only a resolved private address is permanent; a DNS failure may be
        // transient (and is retried by the normal backoff).
        permanent: err instanceof UnsafeDestinationError,
      };
    }
  }
}
