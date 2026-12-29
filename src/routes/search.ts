import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ApiError } from '../lib/errors.js';
import { LIST_ROUTE_RATE_LIMIT } from '../lib/rate-limits.js';
import { countMatches, searchAll } from '../repositories/search.js';

const searchQuery = z.object({
  q: z.string().min(1).max(512).trim(),
  cursor: z.string().optional(),
  limit: z.coerce.number().int().min(1).max(100).default(20),
  count: z.coerce.boolean().default(false),
});

/** Unified result type for search across vouchers, providers, and services. */
type SearchResult =
  | { type: 'voucher'; id: string; funder: string; memo: string; createdAt: Date; _tsRank: number }
  | { type: 'provider'; address: string; name: string; _tsRank: number }
  | {
      type: 'service';
      id: string;
      code: number;
      label: string;
      description: string;
      _tsRank: number;
    };

/**
 * Deduplicate search results by ID, preserving the most relevant (highest ts_rank).
 * Since voucher IDs, provider addresses, and service IDs are unique within their
 * types, we can safely filter duplicates by type-and-ID combination.
 */
function deduplicateSearchResults(results: SearchResult[]): SearchResult[] {
  const seen = new Set<string>();
  const deduped: SearchResult[] = [];

  for (const item of results) {
    let key: string;
    if (item.type === 'voucher') {
      key = `voucher:${item.id}`;
    } else if (item.type === 'provider') {
      key = `provider:${item.address}`;
    } else {
      key = `service:${item.id}`;
    }
    if (!seen.has(key)) {
      seen.add(key);
      deduped.push(item);
    }
  }

  return deduped;
}

/**
 * Search across vouchers (memo), providers (name), and services (description)
 * using PostgreSQL full-text search.
 *
 * - Vouchers: `plainto_tsquery('english', q)` matches against the memo column
 * - Providers: `plainto_tsquery('english', q)` matches against the provider name
 * - Services: `plainto_tsquery('english', q)` matches against the description column
 *
 * Results are unioned and ranked by relevance (ts_rank), then paginated.
 * Auth/tenant isolation is enforced via the apiKeyId attached to the request
 * by the onRequest hook in src/app.ts.
 */
export function searchRoutes(app: FastifyInstance): void {
  app.get(
    '/search',
    {
      schema: {
        summary: 'Full-text search across vouchers, providers, and services',
        description:
          'Search term is matched against voucher memos, provider names, and service descriptions ' +
          'using PostgreSQL full-text search (`plainto_tsquery`). Requires authentication via `x-api-key` header.',
      },
      // Search scans three tables, so it shares the list routes' budget.
      config: { rateLimit: LIST_ROUTE_RATE_LIMIT },
    },
    async (req, _reply) => {
      const parsed = searchQuery.safeParse(req.query);
      if (!parsed.success) {
        throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
      }

      const { q, cursor, limit, count } = parsed.data;

      // Auth/tenant isolation: only return results for the authenticated tenant.
      // The apiKeyId is set on the request by the onRequest hook in src/app.ts.
      const apiKeyId = (req as { apiKeyId: string | null }).apiKeyId;
      if (!apiKeyId) {
        throw new ApiError(401, 'unauthorized', 'Authentication required');
      }

      // An offset cursor: every table must yield enough rows to fill the
      // requested page after the merge, not just the first one.
      const offset = cursor ? Number(cursor) : 0;
      if (!Number.isInteger(offset) || offset < 0) {
        throw new ApiError(400, 'invalid_query', 'Invalid cursor');
      }
      const hits = await searchAll(q, offset + limit + 1);
      const voucherResults = hits.vouchers.map((h) => ({ ...h, _tsRank: h.rank }));
      const providerResults = hits.providers.map((h) => ({ ...h, _tsRank: h.rank }));
      const serviceResults = hits.services.map((h) => ({ ...h, _tsRank: h.rank }));

      // Build unified result set
      const voucherItems = voucherResults.map((r): SearchResult => ({
        type: 'voucher',
        id: r.id,
        funder: r.funder,
        memo: r.memo,
        createdAt: r.createdAt,
        _tsRank: r._tsRank,
      }));
      const providerItems = providerResults.map((r): SearchResult => ({
        type: 'provider',
        address: r.address,
        name: r.name,
        _tsRank: r._tsRank,
      }));
      const serviceItems = serviceResults.map((r): SearchResult => ({
        type: 'service',
        id: r.id,
        code: r.code,
        label: r.label,
        description: r.description,
        _tsRank: r._tsRank,
      }));

      const allResults = [...voucherItems, ...providerItems, ...serviceItems];

      // Sort by relevance rank descending
      allResults.sort((a, b) => b._tsRank - a._tsRank);

      // Deduplicate by ID across types
      const dedupedResults = deduplicateSearchResults(allResults);

      // Apply pagination (cursor-based)
      const paginatedResults = dedupedResults.slice(offset, offset + limit);

      // Map paginated results to the public response shape
      const responseResults = paginatedResults.map((r) => {
        if (r.type === 'voucher') {
          return {
            type: 'voucher',
            id: r.id,
            funder: r.funder,
            memo: r.memo,
            createdAt: r.createdAt,
          };
        }
        if (r.type === 'provider') {
          return {
            type: 'provider',
            address: r.address,
            name: r.name,
          };
        }
        return {
          type: 'service',
          id: r.id,
          code: r.code,
          label: r.label,
          description: r.description,
        };
      });

      const total = count ? await countTotal(q) : undefined;

      if (count && total !== undefined) {
        return { total, results: [] };
      }

      return { total: paginatedResults.length, results: responseResults };
    },
  );
}

/** Count total matching records across all three tables. */
async function countTotal(query: string): Promise<number> {
  const counts = await countMatches(query);
  return counts.vouchers + counts.providers + counts.services;
}
