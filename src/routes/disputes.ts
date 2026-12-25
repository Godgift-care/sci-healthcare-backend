import type { FastifyInstance } from 'fastify';

import { findDispute } from '../lib/disputes.js';
import { ApiError } from '../lib/errors.js';
import { parseEventData } from './vouchers/events.js';

export function disputeRoutes(app: FastifyInstance): void {
  /**
   * Everything that happened in one dispute, oldest first (#455).
   *
   * `{id}` is the voucher id. An unknown voucher and one that was never
   * disputed answer the same 404: either way there is no such dispute.
   */
  app.get(
    '/disputes/:id/timeline',
    {
      schema: {
        tags: ['disputes'],
        summary: "Every event in a dispute's lifecycle, oldest first",
      },
    },
    async (req) => {
      const { id } = req.params as { id: string };
      const dispute = await findDispute(id);
      if (!dispute) throw new ApiError(404, 'dispute_not_found', 'Dispute not found');

      return {
        disputeId: dispute.id,
        status: dispute.status,
        reason: dispute.reason,
        outcome: dispute.outcome,
        resolvedAt: dispute.resolvedAt,
        resolvedBy: dispute.resolvedBy,
        total: dispute.events.length,
        events: dispute.events.map((e) => ({
          id: e.id,
          contract: e.contract,
          name: e.name,
          ledger: e.ledger,
          txHash: e.txHash,
          closedAt: e.closedAt,
          data: parseEventData(e.data),
        })),
      };
    },
  );
}
