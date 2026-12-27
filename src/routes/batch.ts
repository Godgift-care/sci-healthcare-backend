import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { ApiError, problemDetails } from '../lib/errors.js';
import { errorMessage, negotiateLanguage, type Language } from '../lib/i18n.js';

/**
 * The maximum number of independent read requests one batch may contain.
 *
 * A batch is a convenience for a page fetching several resources at once,
 * not a way to turn one request into an unbounded scan: every sub-request
 * still goes through its own route's validation and rate limit, and this cap
 * bounds the work one caller can queue in a single connection.
 */
export const MAX_BATCH_SIZE = 20;

/**
 * The resource roots a sub-request may read.
 *
 * Only JSON read routes are allowed. Non-JSON and streaming routes
 * (`/stream`, `/vouchers.csv`, `/receipts.csv`, `/feed.xml`) and
 * operational documents (`/metrics`, `/openapi.json`, `/docs`,
 * `/schemas/...`, `/.well-known/...`) are deliberately excluded: a batch is
 * for data reads, and an `app.inject()` of an SSE route would never finish.
 * The version prefix (`/v1`) is optional, so both canonical and legacy alias
 * paths work, just as they do when called directly.
 */
const ALLOWED_ROOTS = new Set([
  'attesters',
  'countries',
  'deployments',
  'governance',
  'health',
  'indexer',
  'providers',
  'ready',
  'receipts',
  'services',
  'sponsors',
  'stats',
  'transactions',
  'version',
  'vouchers',
]);

const MAX_PATH_LENGTH = 2048;
/** Control characters, backslashes and fragments cannot belong in a read path. */
function hasForbiddenPathChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || value[i] === '\\' || value[i] === '#') return true;
  }
  return false;
}

const batchBody = z.object({
  requests: z.array(z.unknown()).min(1).max(MAX_BATCH_SIZE),
});

type ParsedRequest = { ok: true; url: string } | { ok: false; reason: string };

/**
 * Validates a single sub-request shape and path without running it.
 *
 * Each item is validated on its own so one malformed entry never rejects the
 * other independent reads in the same batch; the caller turns a failure into
 * that item's own `400` result.
 */
function parseSubRequest(item: unknown): ParsedRequest {
  let rawPath: string | undefined;
  let method: string | undefined;

  if (typeof item === 'string') {
    rawPath = item;
  } else if (typeof item === 'object' && item !== null && !Array.isArray(item)) {
    const record = item as Record<string, unknown>;
    if (record.method !== undefined) {
      if (typeof record.method !== 'string') return { ok: false, reason: 'method must be GET' };
      method = record.method;
    }
    const pathValue = record.path;
    const urlValue = record.url;
    const hasPath = pathValue !== undefined;
    const hasUrl = urlValue !== undefined;
    if (hasPath === hasUrl) {
      return { ok: false, reason: 'provide exactly one of `path` or `url`' };
    }
    const value = hasPath ? pathValue : urlValue;
    if (typeof value !== 'string') {
      return { ok: false, reason: '`path` must be a string' };
    }
    rawPath = value;
    if (method !== undefined && method.toUpperCase() !== 'GET') {
      return { ok: false, reason: 'only GET sub-requests are allowed' };
    }
  } else {
    return { ok: false, reason: 'each request must be a path string or an object with `path`' };
  }

  if (method !== undefined && method.toUpperCase() !== 'GET') {
    return { ok: false, reason: 'only GET sub-requests are allowed' };
  }
  if (rawPath === undefined || rawPath.length === 0) {
    return { ok: false, reason: '`path` must not be empty' };
  }
  if (rawPath.length > MAX_PATH_LENGTH) {
    return { ok: false, reason: `\`path\` must be at most ${MAX_PATH_LENGTH} characters` };
  }
  if (!rawPath.startsWith('/') || rawPath.startsWith('//')) {
    return { ok: false, reason: '`path` must start with a single `/`' };
  }
  if (hasForbiddenPathChar(rawPath)) {
    return { ok: false, reason: '`path` contains forbidden characters' };
  }

  const question = rawPath.indexOf('?');
  const pathname = question === -1 ? rawPath : rawPath.slice(0, question);
  const query = question === -1 ? '' : rawPath.slice(question);
  const parts = pathname.split('/').slice(1);
  if (parts.length === 0 || parts.some((part) => part === '' || part === '.' || part === '..')) {
    return { ok: false, reason: '`path` is not a valid route path' };
  }
  const withoutVersion = parts[0] === 'v1' ? parts.slice(1) : parts;
  const root = withoutVersion[0];
  if (root === undefined || !ALLOWED_ROOTS.has(root)) {
    return { ok: false, reason: '`path` does not name an allowed read route' };
  }

  return { ok: true, url: `${pathname}${query}` };
}

/**
 * The problem a failed sub-request validation returns in its own slot. It has
 * no `instance`: the refused value may not be a path at all.
 */
function invalidItemResult(language: Language, reason: string) {
  return {
    status: 400,
    body: problemDetails({
      statusCode: 400,
      code: 'invalid_query',
      message: errorMessage('invalid_query', language, 'Invalid sub-request parameters'),
      details: [{ path: ['requests'], message: reason }],
    }),
  };
}

/**
 * Forwards the caller identity and language so every sub-request is validated
 * and rate-limited exactly as if it had been sent directly. The rate limiter
 * keys on `req.ip` / `x-api-key`, so losing these would pool all batched calls
 * under the loopback address or hide a configured integrator key.
 */
function forwardedHeaders(req: FastifyRequest): Record<string, string> {
  const headers: Record<string, string> = {
    accept: 'application/json',
    'x-forwarded-for': req.ip,
  };
  const apiKey = req.headers['x-api-key'];
  const key = Array.isArray(apiKey) ? apiKey[0] : apiKey;
  if (key) headers['x-api-key'] = key;
  const language = req.headers['accept-language'];
  const lang = Array.isArray(language) ? language.join(',') : language;
  if (lang) headers['accept-language'] = lang;
  return headers;
}

/** Runs one validated sub-request through the real route pipeline. */
async function runSubRequest(
  app: FastifyInstance,
  url: string,
  headers: Record<string, string>,
): Promise<{ status: number; body: unknown }> {
  const res = await app.inject({ method: 'GET', url, headers });
  let body: unknown = null;
  if (res.payload !== '') {
    try {
      body = res.json();
    } catch {
      body = res.payload;
    }
  }
  return { status: res.statusCode, body };
}

export function batchRoutes(app: FastifyInstance): void {
  /**
   * Runs several independent read requests server-side and returns their
   * responses together, in request order.
   *
   * Each sub-request enters the same Fastify pipeline as a direct GET — its
   * own route validation, error envelope, caching headers and rate limit — so
   * one bad or throttled sub-request appears in its own result slot and never
   * fails the others. The batch itself is capped at {@link MAX_BATCH_SIZE}
   * items; a malformed or oversized batch envelope is a top-level `400`.
   */
  app.post(
    '/batch',
    {
      schema: {
        tags: ['batch'],
        summary: 'Run several independent read requests in one call',
        description:
          `Runs up to ${MAX_BATCH_SIZE} independent GET read requests server-side and ` +
          'returns their responses together in request order as `{ results: [{ status, body }] }`. ' +
          'Each sub-request is validated and rate-limited independently against its own route: ' +
          'a missing resource or validation error appears in that entry with its own status and ' +
          'error envelope, and a rate-limited entry answers `429` without failing the rest. ' +
          'Allowed sub-requests are JSON read routes (`/vouchers`, `/providers`, `/receipts`, ' +
          '`/services`, `/countries`, `/attesters`, `/sponsors`, `/governance`, `/deployments`, ' +
          '`/transactions`, `/stats`, `/version`, `/indexer`, `/health`, `/ready`), with or without ' +
          'the `/v1` prefix. Streaming and operational routes (`/stream`, CSVs, `/feed.xml`, ' +
          '`/metrics`, `/openapi.json`, `/docs`, `/schemas/...`) are rejected per item. ' +
          'Request body: `{ "requests": [{ "path": "/v1/vouchers/1" }, ...] }`; `url` is accepted ' +
          'as an alias for `path`.',
      },
    },
    async (req) => {
      const parsed = batchBody.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid request body', parsed.error.issues);
      }

      const language = negotiateLanguage(req.headers['accept-language']);
      const headers = forwardedHeaders(req);
      const items = parsed.data.requests;

      // Run the sub-requests one at a time. The in-memory rate limiter reuses
      // the same counter object for concurrent calls keyed by the same client,
      // so parallel execution would make every entry see the final count.
      // Sequential execution keeps each sub-request's rate-limit result exact.
      const results = [];
      for (const item of items) {
        const checked = parseSubRequest(item);
        if (!checked.ok) {
          results.push(invalidItemResult(language, checked.reason));
        } else {
          results.push(await runSubRequest(app, checked.url, headers));
        }
      }

      return { results };
    },
  );
}
