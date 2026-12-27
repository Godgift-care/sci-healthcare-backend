/**
 * Optional JSON:API (https://jsonapi.org/format/1.1/) representation of the
 * main collections (#415), chosen by the `Accept` header.
 *
 * It is a re-shaping of the finished default response, not a second set of
 * queries: filtering, pagination, `?fields=` and `?include=` behave exactly as
 * they do for `application/json`, and both representations carry the same data.
 */

export const JSON_API_TYPE = 'application/vnd.api+json';

/** Route pattern (without `/v1`) to the collection it serves. */
const COLLECTIONS: Record<string, { type: string; idKey: string }> = {
  '/providers': { type: 'providers', idKey: 'address' },
  '/vouchers': { type: 'vouchers', idKey: 'id' },
  '/receipts': { type: 'receipts', idKey: 'voucherId' },
  '/sponsors': { type: 'sponsors', idKey: 'address' },
};

export type JsonApiCollection = { type: string; idKey: string };

export function jsonApiCollection(routeUrl: string | undefined): JsonApiCollection | null {
  if (!routeUrl) return null;
  const route = routeUrl.startsWith('/v1/') ? routeUrl.slice(3) : routeUrl;
  return COLLECTIONS[route] ?? null;
}

/**
 * - `json-api`: the client prefers the JSON:API media type.
 * - `default`: it did not ask for it, or ranks `application/json` higher.
 * - `not-acceptable`: every JSON:API entry carries a media type parameter this
 *   server does not implement, which the specification answers with 406.
 */
export function negotiateJsonApi(
  accept: string | undefined,
): 'json-api' | 'default' | 'not-acceptable' {
  if (!accept) return 'default';
  let jsonApi = 0;
  let json = 0;
  let unsupported = false;
  let supported = false;
  for (const entry of accept.split(',')) {
    const [rawType = '', ...rawParams] = entry.split(';');
    const type = rawType.trim().toLowerCase();
    if (type !== JSON_API_TYPE && type !== 'application/json') continue;
    let q = 1;
    let extraParameter = false;
    for (const raw of rawParams) {
      const [name = '', value = ''] = raw.split('=');
      const key = name.trim().toLowerCase();
      if (key === 'q') q = Number(value.trim());
      // `profile` may be ignored; `ext` and anything else may not.
      else if (key !== '' && key !== 'profile') extraParameter = true;
    }
    if (!Number.isFinite(q)) q = 0;
    if (type === 'application/json') {
      json = Math.max(json, q);
    } else if (extraParameter) {
      unsupported = true;
    } else {
      supported = true;
      jsonApi = Math.max(jsonApi, q);
    }
  }
  if (unsupported && !supported) return 'not-acceptable';
  return jsonApi > 0 && jsonApi >= json ? 'json-api' : 'default';
}

type Json = Record<string, unknown>;

export type JsonApiResource = {
  type: string;
  id: string;
  attributes?: Json;
  relationships?: Record<string, { data: { type: string; id: string } | null }>;
};

export class JsonApiIdMissingError extends Error {
  constructor(readonly idKey: string) {
    super(`JSON:API responses need an id: include "${idKey}" in ?fields=`);
  }
}

const isObject = (value: unknown): value is Json =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

/**
 * Turns one row into a resource object. Embedded `provider` and `receipt`
 * objects become relationships and their data moves to `included`.
 */
function toResource(
  row: Json,
  { type, idKey }: JsonApiCollection,
  included: Map<string, JsonApiResource>,
): JsonApiResource {
  const id = row[idKey];
  if (typeof id !== 'string') throw new JsonApiIdMissingError(idKey);

  const attributes: Json = {};
  const relationships: NonNullable<JsonApiResource['relationships']> = {};
  for (const [key, value] of Object.entries(row)) {
    // `id` and `type` are reserved; the id is already on the resource.
    if (key === idKey || key === 'id' || key === 'type') continue;

    const related =
      key === 'provider' && type !== 'providers'
        ? { type: 'providers', idKey: 'address' }
        : key === 'receipt' && type === 'vouchers'
          ? { type: 'receipts', idKey: 'voucherId' }
          : null;

    if (related && value === null) {
      relationships[key] = { data: null };
    } else if (related && isObject(value) && typeof value[related.idKey] === 'string') {
      const resource = toResource(value, related, included);
      relationships[key] = { data: { type: resource.type, id: resource.id } };
      // A full record wins over a summary of the same resource.
      const mapKey = `${resource.type}:${resource.id}`;
      const existing = included.get(mapKey);
      included.set(mapKey, {
        ...resource,
        attributes: { ...existing?.attributes, ...resource.attributes },
      });
    } else {
      attributes[key] = value;
    }
  }

  return {
    type,
    id,
    attributes,
    ...(Object.keys(relationships).length > 0 ? { relationships } : {}),
  };
}

/** The document for one page of a collection, built from the default body. */
export function toJsonApiDocument(
  body: Json,
  collection: JsonApiCollection,
  selfUrl: string,
): Json {
  const { [collection.type]: rows, ...meta } = body;
  const included = new Map<string, JsonApiResource>();
  const data = (rows as Json[]).map((row) => toResource(row, collection, included));

  let next: string | null = null;
  if (typeof meta.nextCursor === 'string') {
    const url = new URL(selfUrl, 'http://localhost');
    url.searchParams.set('cursor', meta.nextCursor);
    next = `${url.pathname}${url.search}`;
  }

  return {
    jsonapi: { version: '1.1' },
    links: { self: selfUrl, next },
    meta,
    data,
    ...(included.size > 0 ? { included: [...included.values()] } : {}),
  };
}

/** The default error envelope as a JSON:API error document. */
export function toJsonApiErrors(body: Json, status: number): Json {
  return {
    jsonapi: { version: '1.1' },
    errors: [
      {
        status: String(status),
        ...(typeof body.error === 'string' ? { code: body.error } : {}),
        ...(typeof body.message === 'string' ? { detail: body.message } : {}),
        ...(body.details === undefined ? {} : { meta: { details: body.details } }),
      },
    ],
  };
}
