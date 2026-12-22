import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { prisma } from '../../db.js';
import { ApiError } from '../../lib/errors.js';
import { LIST_ROUTE_RATE_LIMIT } from '../../lib/rate-limits.js';
import { serviceLabels } from '../../lib/services.js';
import { matchesByOriginalVoucherId } from '../../lib/sponsors.js';
import { serialise, type Row } from './serialiser.js';

/**
 * Most ids one bulk lookup accepts (#432).
 *
 * The point of the route is to replace N round trips with one, and the bound
 * keeps a caller from turning it into an unbounded `IN (...)` list that the
 * database has to plan for every time. One hundred covers a page of voucher
 * cards or a day's worklist; anything larger belongs on the paged list route.
 */
export const BULK_LOOKUP_MAX_IDS = 100;

/** The request body: one list of voucher ids, at most `BULK_LOOKUP_MAX_IDS`. */
export const bulkQuery = z.object({
  ids: z
    .array(z.string().min(1).max(64))
    .min(1, 'must contain at least one id')
    .max(BULK_LOOKUP_MAX_IDS, `must contain at most ${BULK_LOOKUP_MAX_IDS} ids`),
});

/**
 * Vouchers for a list of ids, in the order the caller sent them (#432).
 *
 * A voucher that does not exist is not an error: the caller asked about many
 * ids at once and needs to know which of them the read model does not have,
 * so the answer is `missing` rather than a 404 for the whole request. The
 * shape of each voucher is the one `GET /vouchers` returns, so a client can
 * reuse the same type for both.
 *
 * Labels and matching-desk rows are still read in one batch each, never one
 * query per id.
 */
export function registerVoucherBulk(app: FastifyInstance): void {
  app.post(
    '/vouchers/bulk',
    {
      schema: {
        summary: 'Look up many vouchers by id in one request',
        description:
          `Accepts a JSON body \`{ "ids": string[] }\` with 1 to ${BULK_LOOKUP_MAX_IDS} ` +
          'voucher ids. Returns the matching vouchers in request order, plus the ids ' +
          'the read model does not have. Each item has the same shape as a voucher ' +
          'in GET /vouchers. Duplicate ids are answered once.',
      },
      config: { rateLimit: LIST_ROUTE_RATE_LIMIT },
    },
    async (req) => {
      const parsed = bulkQuery.safeParse(req.body);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid request body', parsed.error.issues);
      }

      // A repeated id is one row to read and one row to answer: an `IN` list
      // with duplicates in it would otherwise do the work twice.
      const ids = [...new Set(parsed.data.ids)];

      const vouchers = (await prisma.voucher.findMany({
        where: { id: { in: ids } },
        include: { provider: true },
      })) as unknown as Row[];
      const byId = new Map(vouchers.map((v) => [v.id, v]));
      const found = ids.flatMap((id) => {
        const row = byId.get(id);
        return row ? [row] : [];
      });

      const [labels, matches] = await Promise.all([
        serviceLabels(found),
        matchesByOriginalVoucherId(found.map((v) => v.id)),
      ]);

      return {
        requested: ids.length,
        found: found.length,
        missing: ids.filter((id) => !byId.has(id)),
        vouchers: found.map((v) => serialise(v, labels, matches.get(v.id) ?? null)),
      };
    },
  );
}
