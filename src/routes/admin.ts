import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { prisma } from '../db.js';
import { cursorParam, decodeCursor, encodeCursor, limitParam } from '../lib/cursor.js';
import { ApiError } from '../lib/errors.js';
import { LIST_ROUTE_RATE_LIMIT } from '../lib/rate-limits.js';

const auditQuery = z.object({
  action: z.string().min(1).max(64).optional(),
  cursor: cursorParam,
  limit: limitParam,
  offset: z.coerce.number().int().min(0).default(0),
});

function parseDetails(raw: string): unknown {
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return {};
  }
}

function serialiseEntry(row: {
  id: string;
  action: string;
  actor: string | null;
  target: string | null;
  details: string;
  ledger: number | null;
  txHash: string | null;
  occurredAt: Date;
}) {
  return {
    id: row.id,
    action: row.action,
    actor: row.actor,
    target: row.target,
    details: parseDetails(row.details),
    ledger: row.ledger,
    txHash: row.txHash,
    occurredAt: row.occurredAt,
  };
}

/**
 * Admin audit trail (#436): every indexed admin action, newest first.
 *
 * Indexer-observed actions are written in the same transaction as their
 * projection and keyed by the on-chain event id; operator actions such as an
 * indexer pause write their own row. The list is keyset-paginated on
 * `(occurredAt, id)` so a page stays stable while new actions arrive.
 */
export function adminRoutes(app: FastifyInstance): void {
  app.get(
    '/admin/audit-log',
    {
      config: { rateLimit: LIST_ROUTE_RATE_LIMIT },
      schema: {
        tags: ['admin'],
        summary: 'Paginated audit log of admin actions',
        description:
          'Returns admin actions newest first: parameter changes, dispute resolutions, ' +
          'provider-status changes and indexer pauses/resumes. Filters: `action` (exact ' +
          'action name), `limit` and `offset`; `cursor` resumes from the previous page. A ' +
          'cursor from another filter is not reusable, and `nextCursor` is null on the last page.',
      },
    },
    async (req) => {
      const parsed = auditQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }
      const { action, cursor, limit, offset } = parsed.data;
      const where = action ? { action } : {};

      const pageOf = (rows: Awaited<ReturnType<typeof prisma.adminAuditLog.findMany>>) =>
        rows.map(serialiseEntry);

      if (cursor) {
        const decoded = decodeCursor(cursor);
        if (!decoded) throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
        const cursorDate = new Date(decoded.createdAt);
        if (Number.isNaN(cursorDate.getTime())) {
          throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
        }
        const rows = await prisma.adminAuditLog.findMany({
          where: {
            ...where,
            OR: [
              { occurredAt: { lt: cursorDate } },
              { occurredAt: cursorDate, id: { lt: decoded.id } },
            ],
          },
          orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
          take: limit + 1,
        });
        const hasNext = rows.length > limit;
        const page = hasNext ? rows.slice(0, limit) : rows;
        const last = page[page.length - 1];
        const nextCursor = hasNext && last ? encodeCursor(last.occurredAt, last.id) : null;
        const total = await prisma.adminAuditLog.count({ where });
        return { total, limit, nextCursor, entries: pageOf(page) };
      }

      const [rows, total] = await Promise.all([
        prisma.adminAuditLog.findMany({
          where,
          orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
          take: limit + 1,
          skip: offset,
        }),
        prisma.adminAuditLog.count({ where }),
      ]);
      const hasNext = rows.length > limit;
      const page = hasNext ? rows.slice(0, limit) : rows;
      const last = page[page.length - 1];
      const nextCursor = hasNext && last ? encodeCursor(last.occurredAt, last.id) : null;
      return { total, limit, offset, nextCursor, entries: pageOf(page) };
    },
  );
}
