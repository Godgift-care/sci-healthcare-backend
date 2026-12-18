/**
 * Operator view of events that could not be projected (#417).
 *
 * The same rows `failed:list` and `failed:show` read, without database access.
 * Access takes its own key list, `OPERATOR_API_KEY_HASHES`: integrator keys in
 * `API_KEY_HASHES` only raise rate limits and must not start granting access.
 */
import type { FailedEvent, Prisma } from '@prisma/client';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';

import { prisma } from '../db.js';
import { env } from '../env.js';
import { apiKeyIdForHeader, parseApiKeyHashes } from '../lib/api-keys.js';
import { cursorParam, decodeSortCursor, encodeSortCursor, limitParam } from '../lib/cursor.js';
import { ApiError } from '../lib/errors.js';
import { LIST_ROUTE_RATE_LIMIT } from '../lib/rate-limits.js';
import { decodeEvent, serialiseEventData } from '../stellar/events.js';

const query = z.object({ cursor: cursorParam, limit: limitParam });

/** A patient reference has no place in a triage view, decoded or quoted. */
const redactText = (text: string): string => text.replace(/\b[0-9a-fA-F]{64}\b/g, '[redacted]');

type RawEvent = Parameters<typeof decodeEvent>[0];

function parseRaw(row: FailedEvent): RawEvent | null {
  try {
    return JSON.parse(row.raw) as RawEvent;
  } catch {
    return null;
  }
}

/** The offending event's decoded fields, or null when it cannot be decoded. */
function decodedFields(raw: RawEvent | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const decoded = decodeEvent(raw);
    if (!decoded) return null;
    const fields = Object.fromEntries(
      Object.entries(decoded.fields).filter(([key]) => !key.startsWith('beneficiary')),
    );
    return JSON.parse(serialiseEventData(fields)) as Record<string, unknown>;
  } catch {
    return null;
  }
}

function summarise(row: FailedEvent) {
  const raw = parseRaw(row);
  return {
    id: row.id,
    name: row.name,
    ledger: row.ledger,
    contractId: raw ? String(raw.contractId) : null,
    txHash: typeof raw?.txHash === 'string' ? raw.txHash : null,
    error: redactText(row.error),
    attempts: row.attempts,
    firstSeen: row.firstSeen,
    lastSeen: row.lastSeen,
  };
}

export function failureRoutes(app: FastifyInstance): void {
  const operatorKeys = parseApiKeyHashes(env.OPERATOR_API_KEY_HASHES);

  const requireOperator = (req: FastifyRequest): void => {
    if (apiKeyIdForHeader(req.headers['x-api-key'], operatorKeys) === null) {
      throw new ApiError(401, 'unauthorized', 'An operator API key is required');
    }
  };

  const options = {
    // Hidden from the public OpenAPI document; see docs/api-reference.md.
    schema: { hide: true },
    config: { rateLimit: LIST_ROUTE_RATE_LIMIT },
  };

  app.get('/failures', options, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    requireOperator(req);
    const parsed = query.safeParse(req.query);
    if (!parsed.success) {
      throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
    }
    const { cursor, limit } = parsed.data;

    let after: Prisma.FailedEventWhereInput = {};
    if (cursor) {
      const decoded = decodeSortCursor(cursor);
      const at = new Date(decoded?.value ?? '');
      if (!decoded || Number.isNaN(at.getTime())) {
        throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
      }
      after = { OR: [{ lastSeen: { lt: at } }, { lastSeen: at, id: { lt: decoded.id } }] };
    }

    const rows = await prisma.failedEvent.findMany({
      where: { resolvedAt: null, ...after },
      orderBy: [{ lastSeen: 'desc' }, { id: 'desc' }],
      take: limit + 1,
    });
    const page = rows.slice(0, limit);
    const last = page[page.length - 1];
    return {
      limit,
      nextCursor:
        rows.length > limit && last
          ? encodeSortCursor(last.lastSeen, last.id, 'lastSeen', 'desc')
          : null,
      failures: page.map(summarise),
    };
  });

  app.get('/failures/:id', options, async (req, reply) => {
    reply.header('cache-control', 'no-store');
    requireOperator(req);
    const { id } = req.params as { id: string };
    const row = await prisma.failedEvent.findUnique({ where: { id } });
    if (!row || row.resolvedAt !== null) {
      throw new ApiError(404, 'failure_not_found', 'No unresolved failure with that id');
    }
    return { ...summarise(row), fields: decodedFields(parseRaw(row)) };
  });
}
