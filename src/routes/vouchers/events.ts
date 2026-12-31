import type { FastifyInstance } from 'fastify';

import { ApiError } from '../../lib/errors.js';
import * as contractEventRepository from '../../repositories/contract-events.js';
import * as voucherRepository from '../../repositories/vouchers.js';

export function registerVoucherEvents(app: FastifyInstance): void {
  /**
   * Every contract event for one voucher, oldest first, each with the
   * transaction hash that proved it.
   *
   * This is the receipt trail: "here is the transaction that paid the
   * clinic" is the strongest evidence a transparency product can show, and
   * the projection tables alone only keep the latest state.
   */
  app.get('/vouchers/:id/events', async (req) => {
    const { id } = req.params as { id: string };
    const provider = await voucherRepository.findVoucherProvider(id);
    if (provider === null) throw new ApiError(404, 'voucher_not_found', 'Voucher not found');

    const events = await contractEventRepository.listEventsByVoucher(id);

    return {
      voucherId: id,
      total: events.length,
      events: events.map((e) => ({
        id: e.id,
        contract: e.contract,
        name: e.name,
        ledger: e.ledger,
        txHash: e.txHash,
        closedAt: e.closedAt,
        data: parseEventData(e.data),
      })),
    };
  });
}

/** Stored event data is JSON text; a row that will not parse is surfaced
 *  as null rather than crashing the endpoint. */
export function parseEventData(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}
