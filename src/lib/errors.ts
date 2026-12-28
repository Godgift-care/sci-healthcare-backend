import { STATUS_CODES } from 'node:http';

import { Prisma } from '@prisma/client';
import type { FastifyError, FastifyReply, FastifyRequest } from 'fastify';

import {
  errorMessage,
  filtersFrom,
  languageHeaders,
  negotiateLanguage,
  type Language,
  type MessageParams,
} from './i18n.js';

/**
 * A refusal with a stable code. Routes throw it; the app-level error handler
 * renders it. Anything else — a crash, a Fastify built-in error, a rate-limit
 * rejection — goes through the same mapping, so a client never has to know
 * which layer refused the request or which shape that layer happened to use.
 */
export class ApiError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(statusCode: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.statusCode = statusCode;
    this.code = code;
    if (details !== undefined) this.details = details;
  }
}

/** The media type of every error body (RFC 9457 section 3). */
export const PROBLEM_MEDIA_TYPE = 'application/problem+json';

/**
 * The one error body every endpoint answers with: an RFC 9457 problem (#472).
 *
 * `type`, `title`, `status`, `detail` and `instance` are the standard members.
 * `error`, `message` and `details` are extension members, and they are the
 * envelope this API had before: `docs/api-policy.md` does not let `/v1` drop
 * or rename a response field, so existing clients keep reading them.
 * `message` always equals `detail`.
 */
export type ProblemDetails = {
  /** Identifies the kind of problem; dereferences to its entry in docs/errors.md. */
  type: string;
  /** What the kind of problem is, in English, the same for every occurrence. */
  title: string;
  status: number;
  /** What went wrong this time, in the request's language. */
  detail: string;
  /** The path that was refused, without its query string. */
  instance?: string;
  /** The stable, never-translated code clients switch on. */
  error: string;
  message: string;
  details?: unknown;
};

/**
 * The title of every code the API emits. A code missing here would answer
 * `about:blank`, so `problem-details.test.ts` holds this list, the codes the
 * source throws and the sections of `docs/errors.md` to the same set.
 */
export const PROBLEM_TITLES: Readonly<Record<string, string>> = {
  bad_request: 'Bad request',
  payload_too_large: 'Request body too large',
  payload_too_deep: 'JSON nested too deeply',
  invalid_query: 'Invalid query parameters',
  invalid_cursor: 'Invalid pagination cursor',
  invalid_code: 'Invalid service code',
  invalid_limit: 'Invalid limit',
  unknown_fields: 'Unknown fields requested',
  filter_required: 'Filter required',
  invalid_url: 'Invalid URL',
  provider_not_found: 'Provider not found',
  service_not_found: 'Service not found',
  voucher_not_found: 'Voucher not found',
  receipt_not_found: 'Receipt not found',
  dispute_not_found: 'Dispute not found',
  failure_not_found: 'Failure not found',
  unauthorized: 'Unauthorized',
  attester_not_found: 'Attester not found',
  sponsor_not_found: 'Sponsor not found',
  webhook_subscription_not_found: 'Webhook subscription not found',
  route_not_found: 'Route not found',
  webhook_subscription_exists: 'Webhook subscription already exists',
  webhook_delivery_not_found: 'Webhook delivery not found',
  webhook_delivery_not_failed: 'Webhook delivery not failed',
  unsupported_api_version: 'API version not supported',
  method_not_allowed: 'Method not allowed',
  rate_limited: 'Too many requests',
  internal_error: 'Internal server error',
  database_unavailable: 'Database unavailable',
  maintenance_mode: 'Service under maintenance',
  stream_full: 'Too many open streams',
  admin_disabled: 'Admin API disabled',
  admin_signature_required: 'Admin signature required',
  admin_signature_invalid: 'Admin signature invalid',
  indexer_not_initialized: 'Indexer not initialized',
};

/** Each code has a section in this page, so a problem's `type` can be opened. */
const PROBLEM_TYPE_BASE =
  'https://github.com/Godgift-care/sci-healthcare-backend/blob/main/docs/errors.md';

type ProblemInput = {
  statusCode: number;
  code: string;
  message: string;
  details?: unknown;
  /** The request target; only its path is echoed. */
  url?: string | undefined;
};

/**
 * Builds the problem body for one refusal.
 *
 * The query string is dropped from `instance` because it can carry a
 * `beneficiaryRef`, which must not be copied into a body that ends up in bug
 * reports and client logs.
 */
export function problemDetails(input: ProblemInput): ProblemDetails {
  const { statusCode, code, message, details, url } = input;
  const title = PROBLEM_TITLES[code];
  return {
    // RFC 9457 section 4.2.1: `about:blank` means "no more than the status".
    type: title === undefined ? 'about:blank' : `${PROBLEM_TYPE_BASE}#${code}`,
    title: title ?? STATUS_CODES[statusCode] ?? 'Error',
    status: statusCode,
    detail: message,
    ...(url === undefined ? {} : { instance: url.split(/[?#]/)[0]! }),
    error: code,
    message,
    ...(details === undefined ? {} : { details }),
  };
}

/**
 * Prisma error codes meaning "the database could not serve this query right
 * now" rather than "this query is wrong and would fail again": the server is
 * unreachable (P1001), the database does not exist (P1003), an operation
 * timed out (P1008), a connection came up but the client could not use it
 * (P1009), and the pool or the server is at its connection limit (P2024).
 */
const DATABASE_UNAVAILABLE_CODES = new Set(['P1001', 'P1003', 'P1008', 'P1009', 'P2024']);

/**
 * How long a client is asked to wait before retrying a `503`.
 *
 * Five seconds, which is how long the read model is cached for: a dropped
 * connection is normally back within one indexer poll, and promising more
 * than that would be a guess.
 */
export const DATABASE_RETRY_AFTER_SECONDS = 5;

/**
 * How long a client is asked to wait before retrying during maintenance mode (503).
 *
 * Thirty seconds gives restore and catch-up operations time to proceed without
 * having clients hammer the service on every second (#322).
 */
export const MAINTENANCE_RETRY_AFTER_SECONDS = 30;

/**
 * Whether a thrown value means the database is unreachable (#133).
 *
 * An initialisation error always is one: a client that cannot start or
 * cannot reach its server is a deployment that cannot answer right now,
 * which is exactly what a `503` describes. Everything else is judged by its
 * Prisma code, so a query that is merely wrong stays a `500`.
 */
export function isDatabaseUnavailable(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientInitializationError) return true;
  // A handler can reject with anything, including null and primitives.
  const code = (err as { code?: unknown } | null | undefined)?.code;
  return typeof code === 'string' && DATABASE_UNAVAILABLE_CODES.has(code);
}

/**
 * Maps any thrown value to a status code and its problem body, with the
 * message in the request's language (#157).
 *
 * `acceptLanguage` is the raw `Accept-Language` header; it is negotiated
 * here so every error path — a thrown `ApiError`, a rate-limit rejection, a
 * crash, Fastify's own validation failures — localises the same way. The
 * `error` code is never translated: it is what clients switch on.
 *
 * Unrecognised 5xx errors deliberately lose their message: the cause and
 * stack belong in the log line, not in a response a client may display.
 *
 * A database that is unreachable is the one 5xx with something useful to say,
 * so it becomes `503 database_unavailable` with `Retry-After` (#133). `headers`
 * carries the response headers that go with a body; the error handler applies
 * them.
 */
export function errorEnvelope(
  err: unknown,
  acceptLanguage?: string | string[],
  url?: string,
): { statusCode: number; body: ProblemDetails; headers?: Record<string, string> } {
  const language = negotiateLanguage(acceptLanguage);

  if (err instanceof ApiError) {
    // `filter_required` lists the filters this route accepts and
    // `unknown_fields` the fields the caller got wrong, so the translation
    // keeps that list rather than hard-coding one that drifts (#481).
    const params =
      err.code === 'filter_required'
        ? { filters: filtersFrom(err.message) }
        : err.code === 'unknown_fields'
          ? { fields: filtersFrom(err.message) }
          : {};
    return {
      statusCode: err.statusCode,
      body: problemDetails({
        statusCode: err.statusCode,
        code: err.code,
        message: errorMessage(err.code, language, err.message, params),
        details: err.details,
        url,
      }),
    };
  }

  // A handler can reject with anything, including null and primitives.
  const fastifyError = (err ?? {}) as Partial<FastifyError>;

  // Checked before the status mapping, because a connection failure has no
  // statusCode of its own and would otherwise be flattened into a generic
  // 500. The cause stays in the log; a client only needs to know that this
  // one is worth retrying.
  if (isDatabaseUnavailable(err)) {
    const seconds = String(DATABASE_RETRY_AFTER_SECONDS);
    return {
      statusCode: 503,
      body: problemDetails({
        statusCode: 503,
        code: 'database_unavailable',
        message: errorMessage(
          'database_unavailable',
          language,
          `Database is unavailable, retry in ${seconds} seconds`,
          { seconds },
        ),
        url,
      }),
      headers: { 'retry-after': seconds },
    };
  }

  const statusCode = typeof fastifyError.statusCode === 'number' ? fastifyError.statusCode : 500;

  if (statusCode === 413) {
    return {
      statusCode,
      body: problemDetails({
        statusCode,
        code: 'payload_too_large',
        message: errorMessage(
          'payload_too_large',
          language,
          fastifyError.message || 'Request body is too large',
        ),
        url,
      }),
    };
  }
  if (statusCode === 429) {
    return {
      statusCode,
      body: problemDetails({
        statusCode,
        code: 'rate_limited',
        message: errorMessage('rate_limited', language, 'Too many requests'),
        url,
      }),
    };
  }
  if (statusCode >= 500) {
    return {
      statusCode: 500,
      body: problemDetails({
        statusCode: 500,
        code: 'internal_error',
        message: errorMessage('internal_error', language, 'Internal server error'),
        url,
      }),
    };
  }

  // Fastify's own 4xx errors (used here mainly by the rate limiter and body
  // parser) keep their message; validation errors add the issues as details.
  return {
    statusCode,
    body: problemDetails({
      statusCode,
      code: 'bad_request',
      message: fastifyError.message || errorMessage('bad_request', language, 'Bad request'),
      details: fastifyError.validation,
      url,
    }),
  };
}

/** The `Content-Type` of an error response. */
const PROBLEM_CONTENT_TYPE = `${PROBLEM_MEDIA_TYPE}; charset=utf-8`;

function writeProblem(
  reply: FastifyReply,
  language: Language,
  body: ProblemDetails,
  headers: Record<string, string> = {},
): FastifyReply {
  return (
    reply
      .code(body.status)
      .headers(headers)
      // Says which language `detail` is in, and stops a shared cache from
      // serving it to a client that asked for another (#481).
      .headers(languageHeaders(language, reply.getHeader('vary')))
      .header('content-type', PROBLEM_CONTENT_TYPE)
      .send(body)
  );
}

/** Answers a request with whatever problem a thrown value maps to. */
export function sendError(err: unknown, req: FastifyRequest, reply: FastifyReply): FastifyReply {
  const acceptLanguage = req.headers['accept-language'];
  const { body, headers } = errorEnvelope(err, acceptLanguage, req.url);
  return writeProblem(reply, negotiateLanguage(acceptLanguage), body, headers);
}

/**
 * Answers a request with a problem nothing threw: a hook or the not-found
 * handler refusing it directly. `message` is the English wording, and `params`
 * fills the same values into its translations.
 */
export function sendProblem(
  req: FastifyRequest,
  reply: FastifyReply,
  problem: {
    statusCode: number;
    code: string;
    message: string;
    params?: MessageParams;
    headers?: Record<string, string>;
  },
): FastifyReply {
  const { statusCode, code, message, params, headers } = problem;
  const language = negotiateLanguage(req.headers['accept-language']);
  const body = problemDetails({
    statusCode,
    code,
    message: errorMessage(code, language, message, params),
    url: req.url,
  });
  return writeProblem(reply, language, body, headers);
}

/**
 * The 404 for a path nothing serves. Shared with the feature-flag gate, whose
 * hidden routes must be indistinguishable from ones that do not exist. The
 * method and URL stay in the message in every language: they are what support
 * needs to see.
 */
export function sendRouteNotFound(req: FastifyRequest, reply: FastifyReply): FastifyReply {
  return sendProblem(req, reply, {
    statusCode: 404,
    code: 'route_not_found',
    message: `Route ${req.method} ${req.url} not found`,
    params: { method: req.method, url: req.url },
  });
}

/**
 * The raw HTTP response for a request Node could not parse (#472).
 *
 * There is no request to negotiate a language or read a path from, so it is
 * English and has no `instance`. Node reports a slow request and oversized
 * headers through the same event; both keep the status they would have had.
 */
export function clientErrorResponse(err: { code?: string }): string {
  const [statusCode, message] =
    err.code === 'ERR_HTTP_REQUEST_TIMEOUT'
      ? [408, 'Client timeout']
      : err.code === 'HPE_HEADER_OVERFLOW'
        ? [431, 'Exceeded maximum allowed HTTP header size']
        : [400, 'Malformed HTTP request'];
  const body = JSON.stringify(problemDetails({ statusCode, code: 'bad_request', message }));
  return [
    `HTTP/1.1 ${statusCode} ${STATUS_CODES[statusCode]}`,
    `Content-Length: ${Buffer.byteLength(body)}`,
    `Content-Type: ${PROBLEM_CONTENT_TYPE}`,
    'Connection: close',
    '',
    body,
  ].join('\r\n');
}
