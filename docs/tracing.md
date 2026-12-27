# Tracing (OpenTelemetry)

How to turn tracing on for this service and what it covers. The canonical
home of the OpenTelemetry setup notes, split out of the README.

[Back to the README](../README.md).

Tracing answers "where did the time go in that slow request or indexing
cycle": the Soroban RPC, the database, or our own code.

**On by environment, off by default.** The SDK starts only when
`OTEL_EXPORTER_OTLP_ENDPOINT` is set; with it unset nothing is started,
nothing is exported, and every tracing call in the codebase is a no-op
(`src/tracing.ts`). Which collector to talk to, over which protocol and with
what headers, is the standard OTLP contract (`OTEL_EXPORTER_OTLP_ENDPOINT`,
`OTEL_EXPORTER_OTLP_PROTOCOL`, `OTEL_EXPORTER_OTLP_HEADERS`) plus
`OTEL_SERVICE_NAME` to name the service; the app reads none of its own
tracing variables and stores no credentials.

What you get when it is on:

- **HTTP routes** — one explicit `METHOD /route` server span per request from
  the hook in `src/app.ts` (with method, path, route and status attributes),
  plus spans from the `http` instrumentation (client/server) and the Fastify
  instrumentation. The request span is active for the rest of the request, so
  RPC calls made while serving it are children of the same trace.
- **Database queries** — the Prisma instrumentation wraps Prisma Client, and
  the indexer's projection transaction is additionally wrapped in an explicit
  `db.transaction` span bounded by the commit itself, so a slow transaction is
  visible even before per-query spans are.
- **RPC calls** — explicit `rpc.getHealth`, `rpc.getContractEvents` and
  `rpc.getLatestLedger` spans around the Soroban calls in `src/stellar/indexer.ts`.
- **Indexer cycles** — one `indexer.cycle` span per `tick()`, with an
  `indexer.events_applied` attribute, so a cycle's time splits into its RPC
  waits, its transaction and its idle poll.

## W3C trace context propagation (#451)

Incoming `traceparent` and `tracestate` headers on an API request are parsed
(`extractTraceContext` in `src/tracing.ts`) and become the parent of the
request span, so a caller's trace continues instead of starting a new one.
Invalid values are ignored and the request starts its own trace. The incoming
`tracestate` is carried forward to child spans and outgoing calls.

Outgoing HTTP calls carry the active trace context as W3C headers:

- **Soroban RPC** — the axios request interceptor on every pool endpoint
  (`src/stellar/rpc-pool.ts`) adds the active span's `traceparent` (and
  `tracestate`) before each request, for calls made by the API and by the
  indexer cycle.
- **Webhook deliveries** — `webhook.deliver` requests send the delivery
  span's `traceparent` (and `tracestate`), so a receiver can join the delivery
  to the same trace.

With tracing off there is no active span, so no `traceparent` or `tracestate`
header is sent. `src/__tests__/tracing.test.ts` covers parsing, invalid-header
handling, API request parenting, and outgoing RPC header propagation.

To watch it locally, run any OTLP-speaking collector (Jaeger all-in-one
exposes `http://localhost:4318`), then:

```bash
OTEL_EXPORTER_OTLP_ENDPOINT=http://localhost:4318 OTEL_SERVICE_NAME=sci-healthcare-backend npm run dev
```

A single `GET /v1/vouchers` request should appear as one trace; one indexer
`tick` appears as an `indexer.cycle` with its child spans. The API entry
points call `startTracingIfConfigured()` as the first thing they do
(`src/index.ts`, `src/api.ts`, `src/worker.ts`).

One caveat, stated honestly because it is a property of Node's module system,
not of this wiring: auto-instrumentation hooks a module when that module is
first loaded, and this backend is an ESM package. The manual spans (cycles,
RPC, transaction) are always exact; for the HTTP/Fastify/Prisma instrumenta-
tions to catch their modules, start the process with the OpenTelemetry ESM
hook, e.g.
`node --experimental-loader=@opentelemetry/instrumentation/hook.mjs dist/index.js`.
`src/__tests__/tracing.test.ts` proves the gating (SDK constructed and
started only when the endpoint variable is set) and drives a real
`Indexer.tick()` against an in-memory exporter to assert the cycle, RPC and
transaction spans are emitted with their attributes.
