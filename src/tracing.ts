import { AsyncLocalStorage } from 'node:async_hooks';

import {
  context,
  createTraceState,
  isSpanContextValid,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
  type SpanContext,
  type TraceState,
} from '@opentelemetry/api';
import { FastifyInstrumentation } from '@opentelemetry/instrumentation-fastify';
import { HttpInstrumentation } from '@opentelemetry/instrumentation-http';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { PrismaInstrumentation } from '@prisma/instrumentation';

import { APP_VERSION } from './lib/version.js';

/**
 * OpenTelemetry tracing (#54) and W3C trace-context propagation (#451).
 *
 * The one question this exists to answer is where the time in a slow request
 * or indexer cycle goes: the Soroban RPC, the database, or our own code.
 *
 * The rule is stated in the issue and it is the rule here: the SDK starts
 * only when `OTEL_EXPORTER_OTLP_ENDPOINT` is set, and stays off otherwise.
 * With it unset nothing is started, nothing is exported and every tracer
 * handed out below is the no-op implementation from `@opentelemetry/api` —
 * `withSpan` then costs one function call and nothing else. Tests never see
 * a span unless they install a tracer provider themselves.
 *
 * Which collector to talk to, with what authentication, is entirely the
 * standard OTLP environment contract (`OTEL_EXPORTER_OTLP_ENDPOINT`,
 * `OTEL_EXPORTER_OTLP_HEADERS`, `OTEL_SERVICE_NAME`); this module reads
 * those and nothing app-specific, so any OTLP-speaking backend works and
 * the app stays exporter-agnostic.
 *
 * Incoming HTTP requests can carry a W3C `traceparent` (and `tracestate`)
 * header. `extractTraceContext` turns that pair into the parent context for
 * the request span, and outgoing calls (Soroban RPC, webhook deliveries) use
 * `traceContextHeaders` so the next service continues the same trace.
 */

/** The variable that turns tracing on. Unset or blank means off. */
export const TRACING_ENDPOINT_ENV = 'OTEL_EXPORTER_OTLP_ENDPOINT';

/** W3C Trace Context headers. */
export const TRACEPARENT_HEADER = 'traceparent';
export const TRACESTATE_HEADER = 'tracestate';

/** A header carrier as Node gives it from an incoming request or for fetch. */
export type TraceHeaderCarrier = Record<string, string | string[] | undefined>;

/** True when the environment asks for tracing. */
export function isTracingEnabled(source: NodeJS.ProcessEnv = process.env): boolean {
  const endpoint = source[TRACING_ENDPOINT_ENV];
  return typeof endpoint === 'string' && endpoint.trim().length > 0;
}

let sdk: NodeSDK | null = null;

/**
 * Starts the Node SDK once, when configured; returns `null` when not.
 *
 * HTTP routes, the Fastify request handlers and Prisma queries get their
 * spans from the three instrumentations; indexer-cycle and RPC-call spans
 * are the manual ones in `src/stellar/indexer.ts`. Calling it twice is
 * harmless — the SDK starts once and later calls return the same instance.
 */
export function startTracingIfConfigured(source: NodeJS.ProcessEnv = process.env): NodeSDK | null {
  if (sdk !== null) return sdk;
  if (!isTracingEnabled(source)) return null;

  sdk = new NodeSDK({
    // The trace exporter is resolved by the SDK itself from the standard
    // OTEL_EXPORTER_OTLP_* variables, so no endpoint or credential appears
    // in this file.
    instrumentations: [
      new HttpInstrumentation(),
      new FastifyInstrumentation(),
      new PrismaInstrumentation(),
    ],
  });
  sdk.start();
  return sdk;
}

/**
 * The tracer is resolved per call, not once at module load:
 * `@opentelemetry/api` hands out a no-op tracer while no provider is
 * registered, and a tracer captured at import time keeps that no-op delegate
 * even after `startTracingIfConfigured()` (or a test) registers a real
 * provider afterwards.
 */
function getTracer() {
  return trace.getTracer('sci-healthcare-backend', APP_VERSION);
}

/**
 * Our own active context, so propagation works even before (or without) the
 * SDK registering its async-hooks context manager, as in unit tests that
 * install only a `NodeTracerProvider`. The OpenTelemetry `context.with` is
 * still called so auto-instrumentation sees the same active span.
 */
const localContext = new AsyncLocalStorage<Context>();

/** The context active for this async call: ours first, then OpenTelemetry's. */
export function currentTraceContext(): Context {
  return localContext.getStore() ?? context.active();
}

/** Runs `fn` with `parent` as the active context for both stores. */
export function runWithTraceContext<T>(parent: Context, fn: () => T): T {
  return context.with(parent, () => localContext.run(parent, fn));
}

const TRACEPARENT_PATTERN = /^([0-9a-f]{2})-([0-9a-f]{32})-([0-9a-f]{16})-([0-9a-f]{2})(-.*)?$/;
const ZERO_TRACE_ID = '0'.repeat(32);
const ZERO_SPAN_ID = '0'.repeat(16);

/**
 * Parses a W3C `traceparent` header into a span context, or `null` when the
 * value is missing or invalid.
 *
 * Invalid input is ignored rather than trusted: an upstream trace id must be
 * 32 lower-case hex digits and a span id 16, neither all zero, version `ff`
 * is forbidden, and a version `00` value cannot carry trailing fields. A
 * future version is accepted when it follows the same four-part prefix.
 */
export function parseTraceparent(header: string | string[] | undefined): SpanContext | null {
  const value = Array.isArray(header) ? header[0] : header;
  if (typeof value !== 'string') return null;
  const match = TRACEPARENT_PATTERN.exec(value.trim());
  if (!match) return null;
  const [, version, traceId, spanId, flags, extra] = match;
  if (version === 'ff') return null;
  if (version === '00' && extra !== undefined) return null;
  if (traceId === ZERO_TRACE_ID || spanId === ZERO_SPAN_ID) return null;
  return {
    traceId: traceId!,
    spanId: spanId!,
    traceFlags: parseInt(flags!, 16),
  };
}

/** Parses a W3C `tracestate` header, returning `undefined` when empty/invalid. */
export function parseTracestate(header: string | string[] | undefined): TraceState | undefined {
  if (header === undefined) return undefined;
  const raw = (Array.isArray(header) ? header.join(',') : header).trim();
  if (raw === '') return undefined;
  const state = createTraceState(raw);
  return state.serialize() === '' ? undefined : state;
}

function headerValues(carrier: TraceHeaderCarrier, name: string): string[] {
  const key = Object.keys(carrier).find((candidate) => candidate.toLowerCase() === name);
  if (key === undefined) return [];
  const value = carrier[key];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

function firstHeader(carrier: TraceHeaderCarrier, name: string): string | undefined {
  return headerValues(carrier, name)[0];
}

/**
 * Extracts the W3C trace context from incoming headers.
 *
 * Returns a context holding the remote parent span when a valid `traceparent`
 * is present, and `ROOT_CONTEXT` otherwise. `tracestate` is attached to that
 * span context so it is carried forward on outgoing calls.
 */
export function extractTraceContext(carrier: TraceHeaderCarrier): Context {
  const spanContext = parseTraceparent(firstHeader(carrier, TRACEPARENT_HEADER));
  if (spanContext === null) return ROOT_CONTEXT;

  const tracestateValues = headerValues(carrier, TRACESTATE_HEADER);
  const traceState = parseTracestate(
    tracestateValues.length > 0 ? tracestateValues.join(',') : undefined,
  );
  const remote: SpanContext = {
    ...spanContext,
    isRemote: true,
    ...(traceState !== undefined ? { traceState } : {}),
  };
  return trace.setSpanContext(ROOT_CONTEXT, remote);
}

/** Runs `fn` under the trace context found in `carrier`. */
export function withExtractedTraceContext<T>(carrier: TraceHeaderCarrier, fn: () => T): T {
  return runWithTraceContext(extractTraceContext(carrier), fn);
}

function isSpan(source: Span | Context): source is Span {
  return typeof (source as Span).spanContext === 'function';
}

function spanContextOf(source: Span | Context): SpanContext | undefined {
  return isSpan(source) ? source.spanContext() : trace.getSpanContext(source);
}

/**
 * The W3C trace-context headers for `source`, or for the active span when
 * omitted. Returns `{}` when tracing is off or the context is invalid, so a
 * no-op span never sends a bogus header.
 */
export function traceContextHeaders(source?: Span | Context): Record<string, string> {
  const spanContext =
    source !== undefined ? spanContextOf(source) : trace.getSpanContext(currentTraceContext());
  if (spanContext === undefined || !isSpanContextValid(spanContext)) return {};

  const flags = (spanContext.traceFlags ?? 0).toString(16).padStart(2, '0');
  const headers: Record<string, string> = {
    [TRACEPARENT_HEADER]: `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`,
  };
  const traceState = spanContext.traceState?.serialize();
  if (traceState !== undefined && traceState !== '') {
    headers[TRACESTATE_HEADER] = traceState;
  }
  return headers;
}

/** Adds the active (or explicit) W3C trace context to an outgoing carrier. */
export function injectTraceContext(
  carrier: TraceHeaderCarrier,
  source?: Span | Context,
): TraceHeaderCarrier {
  Object.assign(carrier, traceContextHeaders(source));
  return carrier;
}

/**
 * The W3C `traceparent` header value for `span`, or undefined when it has no
 * valid context.
 *
 * Outgoing calls that are not covered by an auto-instrumentation — webhook
 * deliveries are the case this exists for (#268) — pass this explicitly, so
 * a receiver can continue the trace. With tracing off the span is a no-op
 * with no valid context, and nothing is sent.
 */
export function traceparentHeader(span: Span): string | undefined {
  return traceContextHeaders(span)[TRACEPARENT_HEADER];
}

export type StartSpanOptions = {
  /** Parent context; defaults to the active context. */
  parent?: Context;
  kind?: SpanKind;
  attributes?: Attributes;
};

/**
 * Starts a span without making it active, for lifecycle hooks (such as a
 * Fastify request) that start and end around separate callbacks.
 */
export function startSpan(name: string, options: StartSpanOptions = {}): Span {
  const { parent = currentTraceContext(), kind, attributes } = options;
  return getTracer().startSpan(
    name,
    {
      ...(kind !== undefined ? { kind } : {}),
      ...(attributes !== undefined ? { attributes } : {}),
    },
    parent,
  );
}

/**
 * Runs `fn` as one span named `name`.
 *
 * The whole point is spans for the parts auto-instrumentation cannot see —
 * the indexer cycle, the calls into Soroban RPC, the projection
 * transaction — written against `@opentelemetry/api` so the code is
 * identical whether or not the SDK is running. An error is recorded on the
 * span and rethrown untouched; the span always ends.
 */
export async function withSpan<T>(
  name: string,
  fn: (span: Span) => Promise<T>,
  options: StartSpanOptions = {},
): Promise<T> {
  const parent = options.parent ?? currentTraceContext();
  const span = startSpan(name, { ...options, parent });
  const active = trace.setSpan(parent, span);
  return runWithTraceContext(active, async () => {
    try {
      return await fn(span);
    } catch (err) {
      span.recordException(err instanceof Error ? err : new Error(String(err)));
      span.setStatus({
        code: SpanStatusCode.ERROR,
        ...(err instanceof Error ? { message: err.message } : {}),
      });
      throw err;
    } finally {
      span.end();
    }
  });
}
