import { readFile } from 'node:fs/promises';

import { Ajv2020 } from 'ajv/dist/2020.js';
import { beforeAll, describe, expect, it } from 'vitest';

/**
 * Issue #462: every API response is validated against the published OpenAPI
 * schema, so the documentation and the implementation cannot drift apart
 * silently.
 *
 * `openapi-contract.test.ts` keeps `openapi.json` identical to `app.swagger()`
 * and `api-response-snapshots.test.ts` keeps the committed response payloads
 * identical to live responses. This test closes the loop: each captured
 * response body must satisfy the schema `openapi.json` publishes for that
 * status and media type.
 */

type MediaObject = { schema?: JsonSchema; example?: unknown };
type ResponseObject = { content?: Record<string, MediaObject> };
type OperationObject = { responses?: Record<string, ResponseObject> };
type OpenApiDocument = {
  components?: { schemas?: Record<string, JsonSchema> };
  paths: Record<string, Record<string, OperationObject>>;
};
type JsonSchema = Record<string, unknown>;

type SnapshotEntry = {
  request: string;
  status: number;
  contentType: string;
  body: unknown;
};

const spec = JSON.parse(
  await readFile(new URL('../../openapi.json', import.meta.url), 'utf8'),
) as OpenApiDocument;
const snapshots = JSON.parse(
  await readFile(new URL('./snapshots/api-response-payloads.json', import.meta.url), 'utf8'),
) as Record<string, SnapshotEntry>;

const ajv = new Ajv2020({
  allErrors: true,
  strict: false,
  validateFormats: false,
});

beforeAll(() => {
  // Register the whole document so local `#/components/schemas/...` pointers
  // resolve exactly the way they do for a client reading openapi.json.
  ajv.addSchema(spec as unknown as JsonSchema, 'openapi.json');
});

function mediaTypeFor(contentType: string): string {
  return contentType.split(';')[0]!.trim().toLowerCase();
}

function openApiPath(key: string): { method: string; path: string } {
  const space = key.indexOf(' ');
  const method = key.slice(0, space).toLowerCase();
  let path = key.slice(space + 1);
  if (!path.startsWith('/v1/') && path !== '/v1') path = `/v1${path}`;
  return { method, path };
}

function responseMedia(key: string, status: number, contentType: string): MediaObject | undefined {
  const { method, path } = openApiPath(key);
  const operation = spec.paths[path]?.[method];
  const response = operation?.responses?.[String(status)];
  const mediaType = mediaTypeFor(contentType);
  return response?.content?.[mediaType];
}

/** Compile one response schema against the document's shared components. */
function failuresFor(schema: JsonSchema, value: unknown): string[] {
  // Local `#/...` pointers resolve relative to their own schema root, so
  // rewrite them to point at the registered OpenAPI document.
  const normalised = JSON.parse(
    JSON.stringify(schema).replaceAll('"#/', '"openapi.json#/'),
  ) as JsonSchema;

  let validate: ReturnType<typeof ajv.compile>;
  try {
    validate = ajv.compile(normalised);
  } catch (error) {
    return [`schema could not be compiled: ${(error as Error).message}`];
  }
  if (validate(value)) return [];
  return (validate.errors ?? []).map((error) => {
    const path = error.instancePath || '/';
    return `${path} ${error.message ?? 'invalid'}`;
  });
}

describe('API responses match the OpenAPI schema (#462)', () => {
  it('validates every captured response that has a published schema', () => {
    const failures: string[] = [];
    let validated = 0;
    let successSchemas = 0;

    for (const [key, entry] of Object.entries(snapshots)) {
      const media = responseMedia(key, entry.status, entry.contentType);
      if (media?.schema === undefined) continue;
      validated += 1;
      if (entry.status < 400) successSchemas += 1;
      const messages = failuresFor(media.schema, entry.body);
      if (messages.length > 0) {
        failures.push(`${key} ${entry.status}: ${messages.join('; ')}`);
      }
    }

    expect(failures).toEqual([]);
    expect(validated).toBeGreaterThan(0);
    expect(successSchemas).toBeGreaterThan(0);
  });

  it('publishes the shared error envelope schema error responses point at', () => {
    const envelope = spec.components?.schemas?.ErrorEnvelope;
    expect(envelope).toBeDefined();
    const failing = failuresFor({ ...envelope }, { error: 'only_an_error_code' });
    expect(failing.length).toBeGreaterThan(0);
  });

  it('does not validate a response against another status schema', () => {
    // Guard the lookup itself: asking for a status the route does not
    // document must not fall back to another response's schema.
    expect(responseMedia('GET /v1/health', 599, 'application/json')).toBeUndefined();
    expect(responseMedia('GET /v1/not-a-route', 200, 'application/json')).toBeUndefined();
  });
});
