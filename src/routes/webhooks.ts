import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { listPrisma as prisma } from '../db.js';
import { WEBHOOK_ENDPOINTS } from '../env.js';
import { decodeCursor, encodeCursor, nextPageLink } from '../lib/cursor.js';
import { ApiError } from '../lib/errors.js';
import { endpointLabel } from '../lib/webhooks.js';
import type { Prisma } from '@prisma/client';

const historyQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(256).optional(),
});

type DeliveryHistoryRow = {
  id: string;
  url: string;
  event: string;
  voucherId: string | null;
  status: string | null;
  provider: string | null;
  serviceCode: number | null;
  txHash: string | null;
  ledger: number;
  attempts: number;
  nextAttemptAt: Date;
  deliveredAt: Date | null;
  abandonedAt: Date | null;
  lastError: string | null;
  createdAt: Date;
};

/** The delivery outcome an integrator cares about, derived from timestamps. */
function deliveryStatus(row: Pick<DeliveryHistoryRow, 'deliveredAt' | 'abandonedAt'>): string {
  if (row.deliveredAt !== null) return 'delivered';
  if (row.abandonedAt !== null) return 'abandoned';
  return 'pending';
}

/**
 * Webhook delivery history for the integrator that owns the endpoint (#411).
 *
 * The API key name in `API_KEY_HASHES` is the tenant identity. An endpoint is
 * owned by the integrator named in `WEBHOOK_ENDPOINTS` (`integrator`, with
 * `name`/`tenant` accepted as aliases); a caller only ever sees rows whose
 * `url` belongs to one of its own configured endpoints. Missing or unknown
 * keys are rejected, and a valid key with no endpoints gets an empty page
 * rather than another tenant's rows.
 */
export function webhookRoutes(app: FastifyInstance): void {
  app.get(
    '/webhooks/deliveries',
    {
      schema: {
        tags: ['webhooks'],
        summary: 'List recent webhook deliveries for the calling integrator',
        description:
          'Requires a valid `x-api-key` header whose integrator name owns at least one ' +
          '`WEBHOOK_ENDPOINTS` entry. Returns only that integrator’s deliveries, newest ' +
          'first, with delivery status, attempts and timestamps. Paginated with `limit` and ' +
          'a keyset `cursor`; a `Link` header carries `rel="next"` when more rows exist.',
      },
    },
    async (req, reply) => {
      const integrator = req.apiKeyIntegrator;
      if (integrator === null) {
        throw new ApiError(
          401,
          'unauthorized',
          'A valid x-api-key header is required to read webhook delivery history',
        );
      }

      const parsed = historyQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }
      const { limit, cursor } = parsed.data;

      const ownedUrls = WEBHOOK_ENDPOINTS.filter(
        (endpoint) => endpoint.integrator === integrator || endpoint.provider === integrator,
      ).map((endpoint) => endpoint.url);

      if (ownedUrls.length === 0) {
        return { limit, nextCursor: null, deliveries: [] };
      }

      const where: Prisma.WebhookDeliveryWhereInput = { url: { in: ownedUrls } };
      if (cursor !== undefined) {
        const decoded = decodeCursor(cursor);
        if (!decoded) {
          throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
        }
        const at = new Date(decoded.createdAt);
        if (Number.isNaN(at.getTime())) {
          throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
        }
        where.OR = [{ createdAt: { lt: at } }, { createdAt: at, id: { lt: decoded.id } }];
      }

      const rows = (await prisma.webhookDelivery.findMany({
        where,
        select: {
          id: true,
          url: true,
          event: true,
          voucherId: true,
          status: true,
          provider: true,
          serviceCode: true,
          txHash: true,
          ledger: true,
          attempts: true,
          nextAttemptAt: true,
          deliveredAt: true,
          abandonedAt: true,
          lastError: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        take: limit + 1,
      })) as DeliveryHistoryRow[];

      const hasNext = rows.length > limit;
      const page = hasNext ? rows.slice(0, limit) : rows;
      const last = page[page.length - 1];
      const nextCursor = hasNext && last ? encodeCursor(last.createdAt, last.id) : null;
      const link = nextPageLink(req.url, nextCursor);
      if (link) reply.header('link', link);

      return {
        limit,
        nextCursor,
        deliveries: page.map((row) => ({
          id: row.id,
          event: row.event,
          endpoint: endpointLabel(row.url),
          status: deliveryStatus(row),
          eventStatus: row.status,
          attempts: row.attempts,
          voucherId: row.voucherId,
          provider: row.provider,
          serviceCode: row.serviceCode,
          ledger: row.ledger,
          txHash: row.txHash,
          lastError: row.lastError,
          createdAt: row.createdAt.toISOString(),
          nextAttemptAt: row.nextAttemptAt.toISOString(),
          deliveredAt: row.deliveredAt?.toISOString() ?? null,
          abandonedAt: row.abandonedAt?.toISOString() ?? null,
        })),
      };
    },
  );
}
