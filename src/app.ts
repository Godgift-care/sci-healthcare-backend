import { randomUUID } from 'node:crypto';
import type { IncomingMessage } from 'node:http';

import compress from '@fastify/compress';
import { SpanKind, SpanStatusCode, trace, type Span } from '@opentelemetry/api';
import cors from '@fastify/cors';
import helmet from '@fastify/helmet';
import rateLimit from '@fastify/rate-limit';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import websocket from '@fastify/websocket';
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import {
  jsonSchemaTransform,
  serializerCompiler,
  validatorCompiler,
} from 'fastify-type-provider-zod';

import { env } from './env.js';
import {
  apiVersionFromPath,
  isSupportedApiVersion,
  SUPPORTED_API_VERSIONS,
  versionPrefix,
} from './lib/api-version.js';
import {
  assertPositiveInteger,
  DEFAULT_MAX_BODY_BYTES,
  DEFAULT_MAX_JSON_DEPTH,
  installBodyLimits,
} from './lib/body-limits.js';
import {
  CACHE_CONTROL,
  cacheEtag,
  cachePolicy,
  lastIndexedLedger,
  matchesEtag,
  NO_STORE,
} from './lib/cache.js';
import {
  ApiError,
  clientErrorResponse,
  MAINTENANCE_RETRY_AFTER_SECONDS,
  sendError,
  sendProblem,
  sendRouteNotFound,
} from './lib/errors.js';
import { registerFeatureFlagMiddleware } from './lib/feature-flags.js';
import { allowedMethods, routePatterns, type RoutePattern } from './lib/method-allowed.js';
import { apiKeyIdForHeader, parseApiKeyHashes } from './lib/api-keys.js';
import {
  parseRedactFields,
  redactUrl,
  redactionPaths,
  REDACTED_CENSOR,
} from './lib/log-redaction.js';
import { apiKeyRequests, httpDuration, httpRequests, registry } from './lib/metrics.js';
import { openapiDocsTransform } from './lib/openapi.js';
import { providerMetadataJsonSchema } from './lib/provider-metadata.js';
import { APP_VERSION } from './lib/version.js';
import { adminRoutes } from './routes/admin.js';
import { attesterRoutes } from './routes/attesters.js';
import { batchRoutes } from './routes/batch.js';
import { beneficiaryRoutes } from './routes/beneficiaries.js';
import { failureRoutes } from './routes/failures.js';
import { disputeRoutes } from './routes/disputes.js';
import { feedRoutes } from './routes/feed.js';
import { graphqlRoutes } from './routes/graphql.js';
import { governanceRoutes } from './routes/governance.js';
import { healthRoutes } from './routes/health.js';
import { providerRoutes } from './routes/providers.js';
import { searchRoutes } from './routes/search.js';
import { receiptRoutes } from './routes/receipts.js';
import { serviceRoutes } from './routes/services.js';
import { sponsorRoutes } from './routes/sponsors.js';
import { streamRoutes } from './routes/stream.js';
import { websocketRoutes } from './routes/websocket.js';
import { transactionRoutes } from './routes/transactions.js';
import { webhookRoutes } from './routes/webhooks.js';
import { voucherRoutes } from './routes/vouchers/index.js';
import { webhookRoutes } from './routes/webhooks.js';
import { DEFAULT_RATE_LIMIT } from './lib/rate-limits.js';
import { extractTraceContext, runWithTraceContext, startSpan } from './tracing.js';

/** Update annually — the test fails when this date is less than 30 days away. */
export const SECURITY_TXT_EXPIRES = '2027-11-23T00:00:00.000Z';

/**
 * Request ids are opaque, bounded and safe to put in a log line. Anything
 * else in the header is ignored and replaced, so a caller cannot inject
 * control characters into logs or make them unbounded.
 */
const REQUEST_ID_PATTERN = /^[A-Za-z0-9._:-]{1,128}$/;

function genReqId(req: IncomingMessage): string {
  const header = req.headers['x-request-id'];
  const value = Array.isArray(header) ? header[0] : header;
  return typeof value === 'string' && REQUEST_ID_PATTERN.test(value) ? value : randomUUID();
}

/**
 * Paths whose 2xx responses are pure probe traffic (#224).
 *
 * Exact matches, with the query string removed: `/health?verbose=1` is still a
 * probe, while `/health/extra` is not. `/metrics` is registered at the root
 * only, but `/v1/metrics` is listed so a future alias cannot silently become
 * noisy.
 */
const QUIET_PROBE_PATHS = new Set([
  '/health',
  '/v1/health',
  '/health/details',
  '/v1/health/details',
  '/ready',
  '/v1/ready',
  '/v2/ready',
  '/metrics',
  '/v1/metrics',
  '/v2/metrics',
]);

function isQuietProbePath(request: FastifyRequest): boolean {
  const path = request.raw.url?.split('?')[0]?.split('#')[0] ?? '';
  return QUIET_PROBE_PATHS.has(path);
}

/**
 * Suppresses the two request lines for a *successful* probe, without hiding a
 * failure (#224).
 *
 * Fastify's `disableRequestLogging` is evaluated on the incoming request,
 * before the status code exists, and route-level `logLevel: 'silent'` would
 * also hide a 503 from `/ready`. Both are unacceptable: a failed probe is the
 * one we need in the log. So the incoming line is withheld for probe paths and
 * replayed from `requestCompleted` only when the response was not 2xx. Every
 * other request keeps Fastify's default two lines, including the custom
 * serializer below.
 */
class QuietProbeLogController extends LogController {
  override incomingRequest(
    request: FastifyRequest,
    reply: FastifyReply,
    metadata?: Record<string, unknown>,
  ): void {
    if (isQuietProbePath(request)) return;
    super.incomingRequest(request, reply, metadata);
  }

  override requestCompleted(
    error: Error | null | undefined,
    request: FastifyRequest,
    reply: FastifyReply,
    metadata?: Record<string, unknown>,
  ): void {
    if (!isQuietProbePath(request)) {
      super.requestCompleted(error, request, reply, metadata);
      return;
    }
    if (!error && reply.statusCode >= 200 && reply.statusCode < 300) return;

    super.incomingRequest(request, reply, metadata);
    super.requestCompleted(error, request, reply, metadata);
  }
}

export type BuildAppOptions = {
  logger?: FastifyServerOptions['logger'];
  maintenanceMode?: boolean;
  /** Largest request body in bytes (default 64 KiB). */
  bodyLimit?: number;
  /** Deepest JSON nesting a request body may have (default 32). */
  maxJsonDepth?: number;
  /** Override `ADMIN_SIGNING_SECRET` for tests; empty disables admin routes. */
  adminSigningSecret?: string;
};

declare module 'fastify' {
  interface FastifyRequest {
    apiKeyId: string | null;
    traceSpan: Span | null;
  }
}

/** Probes and metadata endpoints stay truthful during degraded mode. */
function isDegradedExemptPath(url: string): boolean {
  const path = url.split('?')[0]!.split('#')[0]!;
  const normalized = path.startsWith('/v1/') ? path.slice(3) : path;
  return (
    normalized === '/health' ||
    normalized === '/ready' ||
    normalized === '/metrics' ||
    normalized === '/version' ||
    normalized === '/indexer' ||
    normalized === '/openapi.json' ||
    normalized.startsWith('/docs') ||
    normalized.startsWith('/schemas/')
  );
}

function degradedHeaders(status: DegradedStatus): Record<string, string> {
  return {
    'x-indexer-degraded': 'true',
    'x-data-stale': 'true',
    'x-staleness-lag-ledgers': String(status.lagLedgers ?? 0),
    'x-staleness-threshold-ledgers': String(status.thresholdLedgers),
    'x-staleness-banner': status.banner ?? 'Data is stale',
    warning: '110 - "Response is stale"',
  };
}

/**
 * The request half of a log line (`incoming request`, `request completed`)
 * is serialized here instead of by Fastify's default, so the `beneficiaryRef`
 * query parameter is masked before it reaches the log (#55). The shape is
 * deliberately the same fields the default serializer emits, with only the
 * URL run through `redactBeneficiaryRef`. Error logs carry `{ err }` only —
 * validation messages name the failing parameter but never echo its value.
 */
const LOG_REDACT_FIELDS = parseRedactFields(env.LOG_REDACT_FIELDS);

function serializeRequestForLog(req: FastifyRequest): Record<string, unknown> {
  return {
    method: req.method,
    url: redactUrl(req.url, LOG_REDACT_FIELDS),
    version: req.headers['accept-version'],
    host: req.host,
    remoteAddress: req.ip,
    remotePort: req.socket.remotePort,
  };
}

type LoggerOption = NonNullable<FastifyServerOptions['logger']>;

function withRedactedLogging(logger: FastifyServerOptions['logger']): LoggerOption | false {
  if (!logger) return false;
  // A ready-made logger instance is the caller's; only the plain options
  // object can be extended with our request serializer and redaction list.
  if (typeof logger !== 'object' || !('level' in logger)) return logger;
  const options = logger as {
    serializers?: Record<string, (value: unknown) => unknown>;
    redact?: { paths?: string[]; censor?: string } | string[];
  } & object;
  const existingPaths = Array.isArray(options.redact)
    ? options.redact
    : (options.redact?.paths ?? []);
  return {
    ...options,
    serializers: { ...options.serializers, req: serializeRequestForLog },
    redact: {
      paths: [...new Set([...redactionPaths(LOG_REDACT_FIELDS), ...existingPaths])],
      censor: (!Array.isArray(options.redact) && options.redact?.censor) || REDACTED_CENSOR,
    },
  };
}

async function registerRoutes(
  scope: FastifyInstance,
  adminSecrets: readonly string[],
): Promise<void> {
  await scope.register(healthRoutes);
  await scope.register(adminRoutes);
  await scope.register(providerRoutes);
  await scope.register(serviceRoutes);
  await scope.register(searchRoutes);
  await scope.register(voucherRoutes);
  await scope.register(disputeRoutes);
  await scope.register(transactionRoutes);
  await scope.register(webhookRoutes);
  await scope.register(receiptRoutes);
  await scope.register(feedRoutes);
  await scope.register(governanceRoutes);
  await scope.register(attesterRoutes);
  await scope.register(sponsorRoutes);
  await scope.register(streamRoutes);
  await scope.register(websocketRoutes);
  await scope.register(beneficiaryRoutes);
  await scope.register(failureRoutes);
  await scope.register(webhookRoutes);
  await scope.register(adminRoutes, { secrets: adminSecrets });
  await scope.register(batchRoutes);
}

/**
 * Builds the HTTP API without starting the indexer or listening.
 *
 * Kept separate from `index.ts` so route tests can drive the real app
 * through `app.inject()` against a throwaway database.
 */
export async function buildApp(
  opts: BuildAppOptions = { logger: { level: env.LOG_LEVEL } },
): Promise<FastifyInstance> {
  const bodyLimit = opts.bodyLimit ?? DEFAULT_MAX_BODY_BYTES;
  const maxJsonDepth = opts.maxJsonDepth ?? DEFAULT_MAX_JSON_DEPTH;
  assertPositiveInteger(bodyLimit, 'bodyLimit');
  assertPositiveInteger(maxJsonDepth, 'maxJsonDepth');

  const app: FastifyInstance = Fastify({
    logger: withRedactedLogging(opts.logger),
    logController: new QuietProbeLogController(),
    trustProxy: true,
    genReqId,
    bodyLimit,
    // Fastify answers a URL it cannot decode, and Node a request it cannot
    // parse, before any handler or hook runs. Both have their own body shape
    // by default; these keep them on the one every other error uses (#472).
    frameworkErrors: (err, req, reply) => {
      void reply.header('x-request-id', req.id).header('x-stellar-network', env.STELLAR_NETWORK);
      sendError(err, req, reply);
    },
    clientErrorHandler(err, socket) {
      if (err.code === 'ECONNRESET' || socket.destroyed) return;
      app.log.trace({ err }, 'client error');
      if (socket.writable) socket.write(clientErrorResponse(err));
      socket.destroy(err);
    },
  });

  installBodyLimits(app, { maxBodyBytes: bodyLimit, maxJsonDepth });

  // One server span per request, continuing an incoming W3C trace context
  // when the caller supplied one (#451), and active for the rest of the
  // request so outgoing RPC calls inherit the same trace.
  app.decorateRequest('traceSpan', null);
  const requestSpanEnd = new WeakMap<FastifyRequest, () => void>();
  app.addHook('onRequest', (req, reply, done) => {
    const path = req.url.split('?')[0]!.split('#')[0]!;
    const route = req.routeOptions.url;
    const parent = extractTraceContext(req.headers);
    const span = startSpan(`${req.method} ${route ?? path}`, {
      parent,
      kind: SpanKind.SERVER,
      attributes: {
        'http.request.method': req.method,
        'url.path': path,
        ...(route !== undefined ? { 'http.route': route } : {}),
      },
    });
    req.traceSpan = span;

    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      span.setAttribute('http.response.status_code', reply.statusCode);
      if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    };
    requestSpanEnd.set(req, finish);
    // A hijacked response (the SSE stream) never reaches onResponse; its
    // socket close is the fallback that ends the span exactly once.
    reply.raw.once('close', finish);

    runWithTraceContext(trace.setSpan(parent, span), () => done());
  });

  app.addHook('onError', async (req, _reply, err) => {
    const span = req.traceSpan;
    if (!span) return;
    span.recordException(err);
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
  });

  app.addHook('onResponse', (req, _reply, done) => {
    requestSpanEnd.get(req)?.();
    done();
  });

  // One server span per request, continuing an incoming W3C trace context
  // when the caller supplied one (#451), and active for the rest of the
  // request so outgoing RPC calls inherit the same trace.
  app.decorateRequest('traceSpan', null);
  const requestSpanEnd = new WeakMap<FastifyRequest, () => void>();
  app.addHook('onRequest', (req, reply, done) => {
    const path = req.url.split('?')[0]!.split('#')[0]!;
    const route = req.routeOptions.url;
    const parent = extractTraceContext(req.headers);
    const span = startSpan(`${req.method} ${route ?? path}`, {
      parent,
      kind: SpanKind.SERVER,
      attributes: {
        'http.request.method': req.method,
        'url.path': path,
        ...(route !== undefined ? { 'http.route': route } : {}),
      },
    });
    req.traceSpan = span;

    let finished = false;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      span.setAttribute('http.response.status_code', reply.statusCode);
      if (reply.statusCode >= 500) span.setStatus({ code: SpanStatusCode.ERROR });
      span.end();
    };
    requestSpanEnd.set(req, finish);
    // A hijacked response (the SSE stream) never reaches onResponse; its
    // socket close is the fallback that ends the span exactly once.
    reply.raw.once('close', finish);

    runWithTraceContext(trace.setSpan(parent, span), () => done());
  });

  app.addHook('onError', async (req, _reply, err) => {
    const span = req.traceSpan;
    if (!span) return;
    span.recordException(err);
    span.setStatus({ code: SpanStatusCode.ERROR, message: err.message });
  });

  app.addHook('onResponse', (req, _reply, done) => {
    requestSpanEnd.get(req)?.();
    done();
  });

  const isMaintenance =
    opts.maintenanceMode ??
    (process.env.MAINTENANCE_MODE === 'true' || env.MAINTENANCE_MODE === 'true');

  if (isMaintenance) {
    // Maintenance mode is an operational action, so remember when it was
    // last seen enabled (#385). Deduplicated by recordStateChange.
    try {
      await recordStateChange(AUDIT_ACTIONS.MAINTENANCE_ENABLED, 'maintenance', {
        enabled: true,
      });
    } catch {
      // The audit log must not prevent the maintenance guard from starting.
    }
    app.addHook('onRequest', async (req, reply) => {
      const path = req.url.split('?')[0]!.split('#')[0]!;
      if (
        path === '/health' ||
        path === '/v1/health' ||
        path === '/v2/health' ||
        path === '/metrics' ||
        path === '/openapi.json'
      ) {
        return;
      }

      const seconds = String(MAINTENANCE_RETRY_AFTER_SECONDS);
      return sendProblem(req, reply, {
        statusCode: 503,
        code: 'maintenance_mode',
        message: `Service is undergoing maintenance, retry in ${seconds} seconds`,
        params: { seconds },
        headers: { 'retry-after': seconds, 'cache-control': NO_STORE },
      });
    });
  }

  // Read-only degraded mode (#389): when indexing lag passes the threshold,
  // expensive routes are shed and every other response gets staleness
  // headers. The status is recomputed from the cursor on each request, so
  // normal mode resumes automatically once the indexer catches up.
  app.addHook('onRequest', async (req, reply) => {
    if (isDegradedExemptPath(req.url)) return;
    const status = await degradedStatus();
    if (!status.degraded) return;
    req.degradedStatus = status;
    for (const [name, value] of Object.entries(degradedHeaders(status))) {
      reply.header(name, value);
    }
    if (!isShedPath(req.url)) return;
    const seconds = String(MAINTENANCE_RETRY_AFTER_SECONDS);
    return reply
      .code(503)
      .header('retry-after', seconds)
      .header('cache-control', NO_STORE)
      .send({
        error: 'degraded_mode',
        message:
          status.banner ??
          `Service is in degraded mode: the indexer is ${status.lagLedgers} ledgers behind`,
        degraded: true,
        stale: true,
        lagLedgers: status.lagLedgers,
        thresholdLedgers: status.thresholdLedgers,
        indexedLedger: status.indexedLedger,
        latestLedger: status.latestLedger,
      });
  });

  // Every route the app and its plugins register, prefix already applied.
  // The not-found handler reads this to tell a wrong verb from an unknown
  // path (#126), so the hook is installed before anything is registered.
  const registeredRoutes: { method: string | string[]; url: string }[] = [];
  app.addHook('onRoute', (routeOptions) => {
    registeredRoutes.push({ method: routeOptions.method, url: routeOptions.url });
  });

  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);

  // WebSocket upgrades are intercepted by this plugin's router hook, so it
  // must be registered before any route below. Subscribe messages are tiny
  // JSON objects; 64 KiB is far above a legitimate one and bounds what a
  // socket can make the process buffer before the parse in routes/websocket.ts.
  await app.register(websocket, { options: { maxPayload: 65_536 } });

  const configuredApiKeys = parseApiKeyHashes(env.API_KEY_HASHES);
  app.decorateRequest('apiKeyId', null);
  app.decorateRequest('apiKeyIntegrator', null);
  app.addHook('onRequest', (req, _reply, done) => {
    const identity = apiKeyIdentityForHeader(req.headers['x-api-key'], configuredApiKeys);
    req.apiKeyId = identity?.hash ?? null;
    req.apiKeyIntegrator = identity?.name ?? null;
    done();
  });
  // Context attaches onRequest after the API-key hook; the gate itself runs in
  // preValidation, after the rate limiter.
  registerFeatureFlagMiddleware(app);

  await app.register(swagger, {
    openapi: {
      openapi: '3.1.0',
      info: {
        title: 'SCI Healthcare API',
        description:
          'Read-only API for the SCI Healthcare care-voucher protocol on Stellar. ' +
          'All monetary amounts are decimal strings representing i128 values in ' +
          'base units (stroops). A 7-decimal Stellar asset like USDC uses 10^7 ' +
          'base units per whole token, so "30000000" = 3.0000000 USDC. Amounts ' +
          'are strings, not numbers, because they can exceed Number.MAX_SAFE_INTEGER.',
        // Same source as GET /version, so the spec cannot drift from the
        // package the way a literal did.
        version: APP_VERSION,
      },
    },
    transform: jsonSchemaTransform,
    // `transform` converts each route's own schemas; this second hook runs on
    // the finished document, which is where examples and error statuses can be
    // added without touching a response body (`schema.response` is compiled
    // into the live serializer, so declaring one here would be a breaking
    // change under docs/api-policy.md). See src/lib/openapi.ts.
    transformObject: openapiDocsTransform,
  });

  await app.register(swaggerUi, {
    routePrefix: '/docs',
  });

  await app.register(cors, {
    origin: env.CORS_ORIGIN.split(',').map((s) => s.trim()),
    // POST is needed by the bulk voucher lookup (#432) and the GraphQL
    // endpoint (#430); every other route is a read.
    methods: ['GET', 'POST'],
    // `Link` carries the RFC 8288 `rel="next"` page on list routes (#248), so
    // browser clients must be able to read it. `X-Api-Version` says which
    // namespace answered (#431), which a browser client needs for the same
    // reason.
    exposedHeaders: [
      'Link',
      'X-Api-Version',
      'RateLimit-Limit',
      'RateLimit-Remaining',
      'RateLimit-Reset',
    ],
  });

  await app.register(compress);
  await app.register(helmet, {
    contentSecurityPolicy: {
      directives: {
        defaultSrc: ["'self'"],
        baseUri: ["'self'"],
        fontSrc: ["'self'", 'https:', 'data:'],
        formAction: ["'self'"],
        frameAncestors: ["'none'"],
        imgSrc: ["'self'", 'data:'],
        objectSrc: ["'none'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", "'unsafe-inline'"],
        upgradeInsecureRequests: [],
      },
    },
  });
  await app.register(rateLimit, {
    ...DEFAULT_RATE_LIMIT,
    enableDraftSpec: true,
    keyGenerator: (req) => (req.apiKeyId ? `api-key:${req.apiKeyId}` : req.ip),
  });

  // The JSON:API representation of the main collections (#415). It re-shapes
  // the finished body, so queries and pagination are the default ones. Added
  // before the caching hook, and before compression's route-level hook runs.
  app.addHook('onSend', async (req, reply, payload) => {
    const collection = jsonApiCollection(req.routeOptions.url);
    if (!collection) return payload;
    const vary = reply.getHeader('vary');
    reply.header('vary', vary === undefined ? 'Accept' : `${String(vary)}, Accept`);

    const choice = negotiateJsonApi(req.headers.accept);
    if (choice === 'default' || typeof payload !== 'string') return payload;
    if (choice === 'not-acceptable') reply.code(406);

    reply.header('content-type', JSON_API_TYPE);
    const body = JSON.parse(payload) as Record<string, unknown>;
    if (choice === 'not-acceptable') {
      return JSON.stringify(
        toJsonApiErrors(
          { error: 'not_acceptable', message: 'Unsupported JSON:API media type parameter' },
          406,
        ),
      );
    }
    if (reply.statusCode !== 200) {
      return JSON.stringify(toJsonApiErrors(body, reply.statusCode));
    }
    try {
      return JSON.stringify(toJsonApiDocument(body, collection, req.url));
    } catch (error) {
      if (!(error instanceof JsonApiIdMissingError)) throw error;
      reply.code(400);
      return JSON.stringify(
        toJsonApiErrors({ error: 'fields_missing_id', message: error.message }, 400),
      );
    }
  });

  // Every response, including errors and 404s, carries the id that appears
  // in the matching log line, plus the configured Stellar network name.
  //
  // The same hook adds HTTP caching for the read routes. It lives here, in
  // one place, so routes stay unchanged and cannot forget it. The validator
  // is the indexer cursor plus the request URL: the data cannot have changed
  // without a new ledger, and a different filter is a different resource.
  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('x-request-id', req.id);
    reply.header('x-stellar-network', env.STELLAR_NETWORK);

    const degraded = req.degradedStatus;
    if (degraded?.degraded && !isDegradedExemptPath(req.url)) {
      for (const [name, value] of Object.entries(degradedHeaders(degraded))) {
        reply.header(name, value);
      }
      reply.header('cache-control', NO_STORE);
      if (reply.statusCode === 200 && req.method === 'GET') {
        const contentType = String(reply.getHeader('content-type') ?? '');
        const body =
          typeof payload === 'string'
            ? payload
            : Buffer.isBuffer(payload)
              ? payload.toString('utf8')
              : null;
        if (contentType.includes('application/json') && body !== null) {
          try {
            const parsed: unknown = JSON.parse(body);
            if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
              return JSON.stringify({
                ...parsed,
                _meta: {
                  degraded: true,
                  stale: true,
                  lagLedgers: degraded.lagLedgers,
                  thresholdLedgers: degraded.thresholdLedgers,
                  indexedLedger: degraded.indexedLedger,
                  latestLedger: degraded.latestLedger,
                  banner: degraded.banner,
                },
              });
            }
          } catch {
            // Not JSON; keep the original body.
          }
        }
      }
      return payload;
    }

    const policy = cachePolicy(req.routeOptions.url);
    if (policy === NO_STORE) {
      reply.header('cache-control', NO_STORE);
      return payload;
    }
    if (policy === null) return payload;

    // Errors (a missing voucher, a rate-limited client, a database failure)
    // must not be reused: the next request may well succeed.
    if (reply.statusCode !== 200) {
      reply.header('cache-control', NO_STORE);
      return payload;
    }

    reply.header('cache-control', CACHE_CONTROL);
    const lastLedger = await lastIndexedLedger();
    // The read model could not be inspected, so there is no honest validator
    // to offer; serve the response uncacheable rather than lie about it.
    if (lastLedger === null) {
      reply.header('cache-control', NO_STORE);
      return payload;
    }

    // Each representation needs its own validator, or a 304 could revalidate
    // one against the other.
    const representation =
      jsonApiCollection(req.routeOptions.url) && negotiateJsonApi(req.headers.accept) === 'json-api'
        ? `${req.url} ${JSON_API_TYPE}`
        : req.url;
    const etag = cacheEtag(lastLedger, representation);
    reply.header('etag', etag);

    if (matchesEtag(req.headers['if-none-match'], etag)) {
      // Returning null drops the body; Fastify handles 304 framing.
      reply.code(304);
      return null;
    }

    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    sendError(err, req, reply);
    if (reply.statusCode >= 500) req.log.error({ err }, 'request failed');
    else req.log.warn({ err }, 'request rejected');
  });

  // `registeredRoutes` only fills up as scopes register, and the first request
  // cannot arrive before that is finished, so the lookup table is collapsed on
  // demand and kept from then on.
  let routePatternList: RoutePattern[] | null = null;
  const knownPaths = (): RoutePattern[] => (routePatternList ??= routePatterns(registeredRoutes));

  app.setNotFoundHandler((req, reply) => {
    const path = req.url.split('?')[0]!.split('#')[0]!;

    // A version this build does not serve (`/v3/...`) is not an unknown
    // route: say which versions exist, so a client that guessed the next
    // namespace learns the supported set instead of debugging a 404 (#431).
    const requestedVersion = apiVersionFromPath(path);
    if (requestedVersion !== null && !isSupportedApiVersion(path)) {
      const supported = SUPPORTED_API_VERSIONS.map((v) => `v${v}`);
      throw new ApiError(
        404,
        'unsupported_api_version',
        `API version v${requestedVersion} is not supported; supported versions: ${supported.join(', ')}`,
        {
          requestedVersion: `v${requestedVersion}`,
          supportedVersions: supported,
        },
      );
    }

    // A known path called with a verb it does not serve is 405, not 404: the
    // endpoint exists, the method does not. `Allow` says which ones do.
    const allowed = allowedMethods(knownPaths(), req.method, req.url);
    if (allowed) {
      const list = allowed.join(', ');
      return sendProblem(req, reply, {
        statusCode: 405,
        code: 'method_not_allowed',
        message: `Method ${req.method} not allowed for ${path}; allowed: ${list}`,
        params: { method: req.method, path, allowed: list },
        headers: { allow: list },
      });
    }

    return sendRouteNotFound(req, reply);
  });

  app.get('/openapi.json', { schema: { hide: true } }, () => {
    return app.swagger();
  });

  // The published JSON Schema for the off-chain document (#272), so a clinic
  // can validate its file before publishing the pointer. Hidden from the
  // OpenAPI document like the other non-data routes; `docs/api-reference.md`
  // documents it for humans.
  app.get('/schemas/provider-metadata.json', { schema: { hide: true } }, (_req, reply) => {
    reply.header('cache-control', 'public, max-age=86400');
    return providerMetadataJsonSchema;
  });

  // Labelled by route pattern, not URL, so ids in paths cannot blow up the
  // number of series. Unmatched requests share one label.
  app.addHook('onResponse', async (req, reply) => {
    if (req.routeOptions.url === '/metrics') return;
    const labels = {
      method: req.method,
      route: req.routeOptions.url ?? 'unmatched',
      status_code: String(reply.statusCode),
    };
    apiKeyRequests.inc({ api_key_id: req.apiKeyId?.slice(0, 8) ?? 'anonymous' });
    httpRequests.inc(labels);
    httpDuration.observe(labels, reply.elapsedTime / 1000);
  });

  // Scraped by a monitoring system on a fixed interval, so it must not share
  // the public per-IP budget.
  app.get(
    '/metrics',
    { schema: { hide: true }, config: { rateLimit: false } },
    async (_req, reply) => {
      reply.header('content-type', registry.contentType);
      return registry.metrics();
    },
  );

  // RFC 9116 security contact — intentionally not rate-limited so automated
  // scanners can always reach it, and not cached so an updated Expires is
  // served immediately.
  app.get(
    '/.well-known/security.txt',
    { schema: { hide: true }, config: { rateLimit: false } },
    async (_req, reply) => {
      reply.header('content-type', 'text/plain; charset=utf-8').header('cache-control', NO_STORE);
      return [
        'Contact: https://github.com/Godgift-care/sci-healthcare-backend/security/advisories/new',
        'Policy: https://github.com/Godgift-care/sci-healthcare-backend/blob/main/SECURITY.md',
        `Expires: ${SECURITY_TXT_EXPIRES}`,
        '',
      ].join('\n');
    },
  );

  // `/v1` and `/v2` are the versioned namespaces (#431); the unversioned
  // paths stay as aliases for clients already deployed against them, and say
  // so on every response. All three mounts run the same handlers — `/v1` is
  // frozen by the compatibility promise in docs/api-policy.md, so it cannot
  // be broken by whatever `/v2` does next, and today the namespaces answer
  // identically. Registration order is v1, legacy, then v2, so the legacy
  // mount keeps the position in the OpenAPI document it has always had.
  const adminSecrets = parseAdminSecrets(
    opts.adminSigningSecret !== undefined ? opts.adminSigningSecret : env.ADMIN_SIGNING_SECRET,
  );
  await app.register(
    async (v1) => {
      v1.addHook('onSend', async (_req, reply, payload) => {
        reply.header('x-api-version', '1');
        return payload;
      });
      await registerRoutes(v1, adminSecrets);
    },
    { prefix: '/v1' },
  );

  await app.register(async (legacy) => {
    legacy.addHook('onSend', async (req, reply, payload) => {
      reply.header('x-api-version', '1');
      reply.header('deprecation', 'true');
      // A list route may already have set `rel="next"` (#248); keep it and
      // append the alias's successor link instead of replacing the page link.
      const successor = `<${v1Path(req.url)}>; rel="successor-version"`;
      const existing = reply.getHeader('link');
      reply.header(
        'link',
        existing === undefined ? successor : `${String(existing)}, ${successor}`,
      );
      return payload;
    });
    await registerRoutes(legacy, adminSecrets);
  });

  await app.register(
    async (v2) => {
      v2.addHook('onSend', async (_req, reply, payload) => {
        reply.header('x-api-version', '2');
        return payload;
      });
      await registerRoutes(v2, adminSecrets);
    },
    { prefix: '/v2' },
  );

  return app;
}

function v1Path(url: string): string {
  const path = url.replace(/[\r\n]/g, '');
  if (path.startsWith('/v1/') || path === '/v1') return path;
  return `${versionPrefix(1)}${path.startsWith('/') ? path : `/${path}`}`;
}
