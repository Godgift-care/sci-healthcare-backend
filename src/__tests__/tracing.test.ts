import { randomUUID } from 'node:crypto';

import { SpanStatusCode, trace } from '@opentelemetry/api';
import { InMemorySpanExporter, SimpleSpanProcessor } from '@opentelemetry/sdk-trace-base';
import { NodeTracerProvider } from '@opentelemetry/sdk-trace-node';
import type { FastifyBaseLogger } from 'fastify';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { buildApp } from '../app.js';
import { prisma } from '../db.js';
import { WebhookDispatcher, WEBHOOK_SIGNATURE_HEADER } from '../lib/webhooks.js';
import { server } from '../stellar/client.js';
import { Indexer } from '../stellar/indexer.js';
import { collectEvents } from '../stellar/paging.js';
import { createServer } from '../stellar/rpc-pool.js';
import {
  extractTraceContext,
  isTracingEnabled,
  parseTraceparent,
  parseTracestate,
  startTracingIfConfigured,
  traceContextHeaders,
  traceparentHeader,
  withSpan,
} from '../tracing.js';

/**
 * OpenTelemetry tracing (#54).
 *
 * Two halves, matching the two acceptance criteria that can be proven
 * without a collector:
 *
 * 1. the SDK starts only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and
 *    `@opentelemetry/sdk-node` is mocked so no test ever opens an exporter
 *    or registers a global provider behind our back;
 * 2. the manual spans — indexer cycle, RPC calls, the projection
 *    transaction — really appear on an in-memory tracer while a normal
 *    `Indexer.tick()` runs against the throwaway database.
 */

vi.mock('../stellar/paging.js', () => ({
  collectEvents: vi.fn(),
}));

// Hoisted so the vi.mock factory below may reference it.
const sdkCalls = vi.hoisted(() => ({
  constructed: 0,
  started: 0,
  options: [] as { instrumentations?: { instrumentationName: string }[] }[],
}));

vi.mock('@opentelemetry/sdk-node', () => ({
  NodeSDK: class {
    constructor(options: { instrumentations?: { instrumentationName: string }[] }) {
      sdkCalls.constructed += 1;
      sdkCalls.options.push(options);
    }
    start(): void {
      sdkCalls.started += 1;
    }
    async shutdown(): Promise<void> {}
  },
}));

function fakeLog(): FastifyBaseLogger {
  return {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  } as unknown as FastifyBaseLogger;
}

describe('tracing is env-gated (#54)', () => {
  // Order matters: startTracingIfConfigured caches the SDK it starts, so the
  // "off" case has to be observed before the "on" case runs.

  it('isTracingEnabled is false when the endpoint is unset or blank', () => {
    expect(isTracingEnabled({})).toBe(false);
    expect(isTracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: '' })).toBe(false);
    expect(isTracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: '   ' })).toBe(false);
  });

  it('isTracingEnabled is true when the endpoint is set', () => {
    expect(isTracingEnabled({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' })).toBe(true);
  });

  it('starts nothing without the endpoint variable', () => {
    expect(startTracingIfConfigured({})).toBeNull();
    expect(sdkCalls.constructed).toBe(0);
    expect(sdkCalls.started).toBe(0);
  });

  it('constructs and starts the SDK with HTTP, Fastify and Prisma instrumentation when it is set', () => {
    const sdk = startTracingIfConfigured({
      OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318',
    });
    expect(sdk).not.toBeNull();
    expect(sdkCalls.constructed).toBe(1);
    expect(sdkCalls.started).toBe(1);
    expect(sdkCalls.options[0]?.instrumentations?.map((i) => i.instrumentationName).sort()).toEqual(
      [
        '@opentelemetry/instrumentation-fastify',
        '@opentelemetry/instrumentation-http',
        '@prisma/instrumentation',
      ],
    );
  });

  it('does not start a second SDK when called again', () => {
    startTracingIfConfigured({ OTEL_EXPORTER_OTLP_ENDPOINT: 'http://localhost:4318' });
    expect(sdkCalls.constructed).toBe(1);
    expect(sdkCalls.started).toBe(1);
  });
});

describe('withSpan', () => {
  let exporter: InMemorySpanExporter;
  let provider: NodeTracerProvider;

  beforeAll(() => {
    exporter = new InMemorySpanExporter();
    provider = new NodeTracerProvider({
      spanProcessors: [new SimpleSpanProcessor(exporter)],
    });
    provider.register();
  });

  afterAll(async () => {
    await provider.shutdown();
    // Nothing else in this file needs a tracer, and the API refuses a second
    // global provider anyway; the exporter stays in memory for the process.
  });

  beforeEach(() => {
    exporter.reset();
  });

  it('records a span with attributes and returns the value', async () => {
    const value = await withSpan('test.operation', async (span) => {
      span.setAttribute('answer', 42);
      return 'done';
    });
    expect(value).toBe('done');
    const spans = exporter.getFinishedSpans();
    expect(spans.map((s) => s.name)).toEqual(['test.operation']);
    expect(spans[0]?.attributes['answer']).toBe(42);
  });

  it('records the error on the span and rethrows', async () => {
    await expect(
      withSpan('test.failing', async () => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    const span = exporter.getFinishedSpans()[0];
    expect(span?.name).toBe('test.failing');
    expect(span?.status.code).toBe(SpanStatusCode.ERROR);
    expect(span?.events.some((e) => e.name === 'exception')).toBe(true);
  });

  it('nesting child spans under an active parent span', async () => {
    await withSpan('test.parent', async () => {
      await withSpan('test.child', async () => undefined);
    });
    const spans = exporter.getFinishedSpans();
    const parent = spans.find((s) => s.name === 'test.parent');
    const child = spans.find((s) => s.name === 'test.child');
    expect(parent).toBeDefined();
    // OTel SDK 2.x exposes the parent as `parentSpanContext`.
    expect(child?.parentSpanContext?.spanId).toBe(parent?.spanContext().spanId);
  });

  const INCOMING_TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
  const INCOMING_SPAN_ID = '00f067aa0ba902b7';
  const INCOMING_TRACEPARENT = `00-${INCOMING_TRACE_ID}-${INCOMING_SPAN_ID}-01`;

  it('parses valid W3C traceparent and tracestate values', () => {
    expect(parseTraceparent(INCOMING_TRACEPARENT)).toEqual({
      traceId: INCOMING_TRACE_ID,
      spanId: INCOMING_SPAN_ID,
      traceFlags: 1,
    });
    expect(parseTraceparent(['  ' + INCOMING_TRACEPARENT + ' '])).not.toBeNull();
    expect(parseTracestate('vendor=value, other=thing')?.serialize()).toBe(
      'vendor=value,other=thing',
    );
  });

  it('rejects invalid traceparent values instead of trusting them', () => {
    const id = INCOMING_TRACE_ID;
    const span = INCOMING_SPAN_ID;
    expect(parseTraceparent(undefined)).toBeNull();
    expect(parseTraceparent('')).toBeNull();
    expect(parseTraceparent(`00-${'0'.repeat(32)}-${span}-01`)).toBeNull();
    expect(parseTraceparent(`00-${id}-${'0'.repeat(16)}-01`)).toBeNull();
    expect(parseTraceparent(`ff-${id}-${span}-01`)).toBeNull();
    expect(parseTraceparent(`00-${id}-${span}-01-extra`)).toBeNull();
    expect(parseTraceparent(`00-${id.toUpperCase()}-${span}-01`)).toBeNull();
  });

  it('extracts context only when traceparent is valid', () => {
    const valid = extractTraceContext({
      traceparent: INCOMING_TRACEPARENT,
      tracestate: 'congo=t61rcWkgMzE',
    });
    const spanContext = trace.getSpanContext(valid);
    expect(spanContext).toMatchObject({
      traceId: INCOMING_TRACE_ID,
      spanId: INCOMING_SPAN_ID,
      isRemote: true,
    });
    expect(spanContext?.traceState?.get('congo')).toBe('t61rcWkgMzE');

    const invalid = extractTraceContext({
      traceparent: `00-${'0'.repeat(32)}-${INCOMING_SPAN_ID}-01`,
      tracestate: 'congo=t61rcWkgMzE',
    });
    expect(trace.getSpanContext(invalid)).toBeUndefined();
  });

  it('formats traceparent and tracestate headers from a span', async () => {
    const parent = extractTraceContext({
      traceparent: INCOMING_TRACEPARENT,
      tracestate: 'vendor=value',
    });
    await withSpan(
      'test.outgoing',
      async (span) => {
        const headers = traceContextHeaders(span);
        expect(headers.traceparent).toBe(`00-${INCOMING_TRACE_ID}-${span.spanContext().spanId}-01`);
        expect(headers.tracestate).toBe('vendor=value');
        expect(traceparentHeader(span)).toBe(headers.traceparent);
      },
      { parent },
    );
  });

  it('continues an incoming W3C trace context on an API request span (#451)', async () => {
    const app = await buildApp({ logger: false });
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/version',
        headers: {
          traceparent: INCOMING_TRACEPARENT,
          tracestate: 'vendor=value',
        },
      });
      expect(res.statusCode).toBe(200);

      const requestSpan = exporter
        .getFinishedSpans()
        .find((s) => s.attributes['http.request.method'] === 'GET');
      expect(requestSpan).toBeDefined();
      expect(requestSpan?.name).toBe('GET /version');
      expect(requestSpan?.spanContext().traceId).toBe(INCOMING_TRACE_ID);
      expect(requestSpan?.parentSpanContext?.spanId).toBe(INCOMING_SPAN_ID);
      expect(requestSpan?.spanContext().traceState?.get('vendor')).toBe('value');
      expect(requestSpan?.attributes['http.route']).toBe('/version');
      expect(requestSpan?.attributes['http.response.status_code']).toBe(200);
    } finally {
      await app.close();
      exporter.reset();
    }
  });

  it('starts a new trace when an API request has no valid traceparent (#451)', async () => {
    const app = await buildApp({ logger: false });
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/version',
        headers: { traceparent: 'not-a-traceparent' },
      });
      expect(res.statusCode).toBe(200);
      const requestSpan = exporter
        .getFinishedSpans()
        .find((s) => s.attributes['http.request.method'] === 'GET');
      expect(requestSpan).toBeDefined();
      expect(requestSpan?.parentSpanContext).toBeUndefined();
      expect(requestSpan?.spanContext().traceId).toMatch(/^[0-9a-f]{32}$/);
      expect(requestSpan?.spanContext().traceId).not.toBe(INCOMING_TRACE_ID);
    } finally {
      await app.close();
      exporter.reset();
    }
  });

  it('propagates the active request trace to an outgoing Soroban RPC request (#451)', async () => {
    const app = await buildApp({ logger: false });
    // Registering a route after buildApp but before inject is safe; it exercises
    // the request hook exactly as a real route's RPC call would.
    app.get('/__trace-rpc-test', async () => {
      const rpcServer = createServer('https://rpc.example.test');
      const handlers = (
        rpcServer.httpClient.interceptors.request as unknown as {
          handlers: Array<{
            fulfilled: (config: { headers?: Record<string, string> }) => {
              headers?: Record<string, string>;
            };
          }>;
        }
      ).handlers;
      const config = handlers[0]!.fulfilled({ headers: {} });
      return config.headers ?? {};
    });
    try {
      const res = await app.inject({
        method: 'GET',
        url: '/__trace-rpc-test',
        headers: {
          traceparent: INCOMING_TRACEPARENT,
          tracestate: 'vendor=value',
        },
      });
      expect(res.statusCode).toBe(200);
      const headers = res.json() as Record<string, string>;
      expect(headers.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-01$/);
      expect(headers.traceparent).toContain(INCOMING_TRACE_ID);
      expect(headers.tracestate).toBe('vendor=value');

      const requestSpan = exporter
        .getFinishedSpans()
        .find((s) => s.attributes['http.route'] === '/__trace-rpc-test');
      expect(headers.traceparent).toContain(requestSpan!.spanContext().spanId);
    } finally {
      await app.close();
      exporter.reset();
    }
  });

  it('propagates the indexer cycle trace to outgoing Soroban RPC requests (#451)', async () => {
    const rpcServer = createServer('https://rpc.example.test');
    const handlers = (
      rpcServer.httpClient.interceptors.request as unknown as {
        handlers: Array<{
          fulfilled: (config: { headers?: Record<string, string> }) => {
            headers?: Record<string, string>;
          };
        }>;
      }
    ).handlers;

    const sentHeaders = await withSpan('indexer.cycle', async (span) => {
      const config = handlers[0]!.fulfilled({ headers: {} });
      expect(config.headers?.traceparent).toContain(span.spanContext().traceId);
      expect(config.headers?.traceparent).toContain(span.spanContext().spanId);
      return config.headers;
    });
    expect(sentHeaders?.traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
    exporter.reset();
  });

  /** One due outbox row for the tracing cases below. */
  async function queueWebhookDelivery(url: string): Promise<void> {
    await prisma.webhookDelivery.deleteMany();
    const payload = JSON.stringify({
      event: 'voucher_settled',
      voucherId: '9',
      status: 'Settled',
      ledger: 5,
    });
    await prisma.webhookDelivery.create({
      data: {
        id: randomUUID(),
        url,
        event: 'voucher_settled',
        voucherId: '9',
        status: 'Settled',
        ledger: 5,
        payload,
        nextAttemptAt: new Date(),
      },
    });
  }

  it('traces a webhook delivery and forwards a W3C traceparent (#268)', async () => {
    const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    process.env.OTEL_EXPORTER_OTLP_ENDPOINT = 'http://localhost:4318';
    try {
      // A query string in WEBHOOK_URLS may be a token; the span must not
      // carry it, and the payload must never be an attribute.
      const url = 'https://clinic.example.test/hooks?token=super-secret';
      await queueWebhookDelivery(url);

      let sent: RequestInit | undefined;
      const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
        sent = init;
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch;

      const dispatcher = new WebhookDispatcher(fakeLog(), {
        secret: 'trace-test-secret',
        fetchImpl,
        intervalMs: 60_000,
        allowPrivate: true,
      });
      expect(await dispatcher.deliverPending()).toBe(1);

      const span = exporter.getFinishedSpans().find((s) => s.name === 'webhook.deliver');
      expect(span).toBeDefined();
      expect(span?.attributes['webhook.event']).toBe('voucher_settled');
      expect(span?.attributes['webhook.endpoint']).toBe('https://clinic.example.test/hooks');
      expect(span?.attributes['webhook.attempt']).toBe(1);
      expect(JSON.stringify(span?.attributes)).not.toContain('super-secret');
      expect(JSON.stringify(span?.attributes)).not.toContain('"ledger"');

      const headers = sent?.headers as Record<string, string>;
      const traceparent = headers.traceparent;
      expect(traceparent).toMatch(/^00-[0-9a-f]{32}-[0-9a-f]{16}-[0-9a-f]{2}$/);
      expect(traceparent).toContain(span!.spanContext().traceId);
      expect(traceparent).toContain(span!.spanContext().spanId);
      // The signature header is still present alongside it.
      expect(headers[WEBHOOK_SIGNATURE_HEADER]).toMatch(/^[0-9a-f]{64}$/);
    } finally {
      if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
    }
  });

  it('creates no span and sends no traceparent when tracing is not configured (#268)', async () => {
    const previous = process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
    try {
      await queueWebhookDelivery('https://clinic.example.test/hooks');
      let sent: RequestInit | undefined;
      const fetchImpl = vi.fn(async (_url: string, init: RequestInit) => {
        sent = init;
        return new Response(null, { status: 204 });
      }) as unknown as typeof fetch;

      const dispatcher = new WebhookDispatcher(fakeLog(), {
        secret: 'trace-test-secret',
        fetchImpl,
        intervalMs: 60_000,
        allowPrivate: true,
      });
      expect(await dispatcher.deliverPending()).toBe(1);

      expect(exporter.getFinishedSpans().filter((s) => s.name === 'webhook.deliver')).toHaveLength(
        0,
      );
      expect((sent?.headers as Record<string, string>).traceparent).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.OTEL_EXPORTER_OTLP_ENDPOINT;
      else process.env.OTEL_EXPORTER_OTLP_ENDPOINT = previous;
    }
  });

  it('produces real spans for one indexer cycle: cycle, RPC calls and the projection transaction', async () => {
    await prisma.indexerState.upsert({
      where: { id: 1 },
      create: { id: 1, lastLedger: 100 },
      update: {
        lastLedger: 100,
        leaseOwner: null,
        leaseExpiresAt: null,
        gap: false,
        gapOldestLedger: null,
        gapCursorLedger: null,
      },
    });
    vi.spyOn(server, 'getHealth').mockResolvedValue({
      oldestLedger: 1,
      latestLedger: 1000,
    } as never);
    vi.mocked(collectEvents).mockResolvedValue({
      events: [],
      throughLedger: 101,
      hasMore: false,
    } as never);

    const indexer = new Indexer(fakeLog(), {
      lease: {
        acquire: async () => true,
        refresh: async () => true,
        release: async () => {},
        owner: 'test',
        ttlMs: 1,
      } as never,
    });
    // tick() runs one poll: no lease scheduling, no timers to clean up.
    const applied = await indexer.tick();
    expect(applied).toBe(0);

    const names = exporter.getFinishedSpans().map((s) => s.name);
    expect(names).toContain('indexer.cycle');
    expect(names).toContain('rpc.getHealth');
    expect(names).toContain('rpc.getContractEvents');
    expect(names).toContain('db.transaction');

    const cycle = exporter.getFinishedSpans().find((s) => s.name === 'indexer.cycle');
    expect(cycle?.attributes['indexer.events_applied']).toBe(0);
    const tx = exporter.getFinishedSpans().find((s) => s.name === 'db.transaction');
    expect(tx?.attributes['indexer.ledger.through']).toBe(101);

    await indexer.stop();
    exporter.reset();
    vi.restoreAllMocks();
  });
});
