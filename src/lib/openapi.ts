/**
 * Example bodies and error responses for the published OpenAPI document.
 *
 * Issues #295 and #296 ask for two things the route files do not carry: an
 * example beside every `200`, and the `400`/`404`/`429`/`503` a route can
 * actually return. Neither belongs in the routes.
 *
 * A route's `schema.response` is not documentation — `fastify-type-provider-
 * zod` compiles it into the serializer that builds the live body, so writing
 * one here would mean changing what the API answers, and getting it wrong
 * would silently drop fields from real responses. `docs/api-policy.md` calls
 * that a breaking change. So this file documents from the outside, through
 * `@fastify/swagger`'s `transformObject`, which runs when `app.swagger()`
 * builds the document and cannot reach validation or serialization at all.
 *
 * Two consequences to know before editing this file:
 *
 * - The examples are captured bodies, not written ones. They came from this
 *   service answering real requests against the seeded dataset (see
 *   `npm run db:seed` and `docs/RUNBOOK.md`), so every field, every null and
 *   the exact base-unit amount strings are what the API actually sends. Keep
 *   it that way: an invented example is worse than none, because a client
 *   will code against it. `src/__tests__/openapi-docs.test.ts` checks the
 *   field sets against live responses.
 * - Every key is the route pattern without the version prefix, because the
 *   same handler is registered under `/v1`, `/v2` and as a deprecated alias;
 *   one entry documents all three.
 */

import { readFileSync } from 'node:fs';

import type { SwaggerTransformObject } from '@fastify/swagger';

import { stripVersionPrefix } from './api-version.js';
import { PROBLEM_MEDIA_TYPE, problemDetails, type ProblemDetails } from './errors.js';

/** One documented status: what it means and the exact body that comes back. */
export type ResponseDoc = {
  /** Replaces the `Default Response` placeholder Swagger UI would otherwise show. */
  description: string;
  /**
   * A body captured from a running API. When it is an object with a string
   * `error` key it is an instance of the shared problem body, and this file
   * documents it as a `$ref` to `components.schemas.ErrorEnvelope`; anything
   * else (the readiness report, an Atom feed, a CSV, an SSE frame) is
   * documented as an example alone. No response gets a schema this file has
   * invented: the types belong to the routes.
   */
  example: unknown;
  /** Only for routes that do not answer `application/json`. */
  mediaType?: string;
  /** Response headers a client needs to read for this status. */
  headers?: Record<string, unknown>;
};

/** Everything one route answers: its success body and its failure statuses. */
export type OperationDoc = {
  /** Success status when it is not 200 (POST create answers 201). */
  okStatus?: string;
  ok: ResponseDoc;
  /**
   * Every status the route can return besides `200`. The set is read off the
   * route itself — its validation branches, its not-found guards, the rate
   * limit it registers under, and whether it queries the database at all —
   * and each example is the body that path really produces.
   */
  errors?: Record<string, ResponseDoc>;
};

/** The document shape this transform touches, as far as it needs to know. */
type MediaObject = { schema?: Record<string, unknown>; example?: unknown };
type ResponseObject = {
  description?: string;
  content?: Record<string, MediaObject>;
  headers?: Record<string, unknown>;
};
type OperationObject = { responses?: Record<string, ResponseObject> };
export type OpenApiDocument = {
  components?: { schemas?: Record<string, unknown> };
  paths?: Record<string, Record<string, OperationObject>>;
};

/**
 * The one error body every route uses: an RFC 9457 problem, built by
 * `problemDetails()` in `src/lib/errors.ts` (#472).
 *
 * The component keeps the name `ErrorEnvelope`, because client generators turn
 * it into a type name and renaming it would break code generated from an
 * earlier document.
 */
export const ERROR_ENVELOPE_SCHEMA = {
  type: 'object',
  description:
    'The single error body every route answers with, whatever layer refused ' +
    'the request: an RFC 9457 problem, served as `application/problem+json`. ' +
    '`error` is the stable, never-localised code to switch on; `detail` is ' +
    'written for a human and follows `Accept-Language`; `details` appears when ' +
    'the refusal names the failing parameter.',
  properties: {
    type: {
      type: 'string',
      description:
        'Identifies the kind of problem. Opens the section of the error ' +
        'catalogue that documents this `error` code.',
    },
    title: {
      type: 'string',
      description: 'The kind of problem in English, the same for every occurrence.',
    },
    status: { type: 'integer', description: 'The HTTP status code of this response.' },
    detail: {
      type: 'string',
      description:
        'What went wrong this time, localised from the request ' +
        '`Accept-Language`. Subject to change; never a matching key.',
    },
    instance: {
      type: 'string',
      description: 'The path that was refused, without its query string.',
    },
    error: {
      type: 'string',
      description:
        'Machine-readable code, e.g. `invalid_query`, `voucher_not_found`, ' +
        '`rate_limited`, `database_unavailable`. Clients switch on this, not ' +
        'on `detail`.',
    },
    message: {
      type: 'string',
      description: 'The same text as `detail`, kept for clients written before RFC 9457 support.',
    },
    details: {
      description:
        'Validation issues for the offending parameters when the route has ' +
        'them. Their shape follows the library that produced them.',
    },
  },
  required: ['type', 'title', 'status', 'detail', 'error', 'message'],
} as const;

const JSON_MEDIA = 'application/json';

const DOCS_PATH = new URL('../fixtures/openapi-docs.json', import.meta.url);

/** Whether a documented body is a problem rather than, say, the readiness report. */
function isProblem(
  example: unknown,
): example is { error: string; message: string; details?: unknown; instance?: string } {
  return (
    typeof example === 'object' &&
    example !== null &&
    typeof (example as { error?: unknown }).error === 'string'
  );
}

/** Values for the path parameters in an example's `instance`. */
const SAMPLE_PARAMS: Readonly<Record<string, string>> = {
  address: 'GA64IEGSITBY4EVMROLT24OV4CT7X2LWARAXNRRILIQLQ2CEFTPJWS4P',
  code: '101',
  hash: '0'.repeat(64),
  id: '999999',
  voucherId: '999999',
};

/**
 * The fixture file stores what varies between errors — the code, the message
 * and its details — and the standard members are added by the function that
 * builds live responses, so an example cannot drift from the format the API
 * sends. An entry names its own `instance` when the path is what was wrong.
 */
function withProblemMembers(key: string, status: string, doc: ResponseDoc): ResponseDoc {
  if (!isProblem(doc.example)) return doc;
  const { error, message, details, instance } = doc.example;
  const path = key.slice(key.indexOf(' ') + 1);
  const example: ProblemDetails = problemDetails({
    statusCode: Number(status),
    code: error,
    message,
    details,
    url:
      instance ??
      `/v1${path.replace(/\{(\w+)\}/g, (whole, name: string) => SAMPLE_PARAMS[name] ?? whole)}`,
  });
  return { ...doc, example };
}

/**
 * The documented routes, keyed by `METHOD /pattern` without the version
 * prefix. `/metrics` and `/openapi.json` are `hide: true` and so are not
 * operations in the document; `src/__tests__/openapi-docs.test.ts` keeps this
 * map and the registered routes in lockstep in both directions.
 */
export const API_DOCS: Record<string, OperationDoc> = Object.fromEntries(
  Object.entries(JSON.parse(readFileSync(DOCS_PATH, 'utf8')) as Record<string, OperationDoc>).map(
    ([key, doc]) => [
      key,
      {
        ...doc,
        ...(doc.errors === undefined
          ? {}
          : {
              errors: Object.fromEntries(
                Object.entries(doc.errors).map(([status, error]) => [
                  status,
                  withProblemMembers(key, status, error),
                ]),
              ),
            }),
      },
    ],
  ),
);

/**
 * `GET /v1/providers/{address}`, `GET /v2/providers/{address}` and
 * `GET /providers/{address}` are one route (#431), documented once.
 */
function docKey(method: string, url: string): string {
  return `${method.toUpperCase()} ${stripVersionPrefix(url)}`;
}

/**
 * Add the examples and error statuses to a finished OpenAPI document.
 *
 * Registered as `transformObject`, which `@fastify/swagger` calls after every
 * route has been resolved, so this runs once per generated document and
 * nowhere in the request path. A route whose schemas it cannot find simply
 * keeps whatever the route documented: the contract test, not a throw here,
 * is what stops a new route from going undocumented.
 *
 * The signature is the plugin’s own option type, so the one cast below is
 * only the boundary between the document the plugin declares and the
 * narrower shape this file edits.
 */
export const openapiDocsTransform: SwaggerTransformObject = (documentObject) => {
  // The plugin hands over either an OpenAPI document or a Swagger 2.0 one;
  // this API publishes OpenAPI 3.1 (`openapi: '3.1.0'` in src/app.ts).
  if (!('openapiObject' in documentObject)) return documentObject.swaggerObject;

  const document = documentObject.openapiObject as unknown as OpenApiDocument;

  const components = (document.components ??= {});
  const schemas = (components.schemas ??= {});
  // Written through the component rather than inlined per operation: one
  // error shape, generated once, is what lets a client generator emit a
  // single error type instead of one per route (#296).
  schemas.ErrorEnvelope = { ...ERROR_ENVELOPE_SCHEMA };

  for (const [url, pathItem] of Object.entries(document.paths ?? {})) {
    for (const [method, operation] of Object.entries(pathItem)) {
      const doc = API_DOCS[docKey(method, url)];
      if (doc === undefined) continue;
      const responses = (operation.responses ??= {});
      const okStatus = doc.okStatus ?? '200';
      if (okStatus !== '200') delete responses['200'];
      documentStatus(responses, okStatus, doc.ok);
      for (const [status, error] of Object.entries(doc.errors ?? {})) {
        documentStatus(responses, status, error);
      }
    }
  }

  return documentObject.openapiObject;
};

/**
 * Documents one status of one operation without disturbing what the route
 * already declared: an existing media object keeps its schema, which is the
 * only schema here that came from compiled code rather than from a capture.
 */
function documentStatus(
  responses: Record<string, ResponseObject>,
  status: string,
  doc: ResponseDoc,
): void {
  const mediaType = doc.mediaType ?? (isProblem(doc.example) ? PROBLEM_MEDIA_TYPE : JSON_MEDIA);
  const response = (responses[status] ??= {});
  const media = ((response.content ??= {})[mediaType] ??= {});

  response.description = doc.description;
  if (media.schema === undefined && isProblem(doc.example)) {
    media.schema = { $ref: '#/components/schemas/ErrorEnvelope' };
  }
  media.example = doc.example;
  if (doc.headers !== undefined) response.headers = doc.headers;
}
