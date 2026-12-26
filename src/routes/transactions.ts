import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { ApiError } from '../lib/errors.js';
import * as contractEventRepository from '../repositories/contract-events.js';

/** A transaction hash is exactly 32 bytes, represented as 64 hexadecimal digits. */
const TX_HASH = /^[0-9a-fA-F]{64}$/;

export function transactionRoutes(app: FastifyInstance): void {
  app.get(
    '/transactions/:hash/events',
    {
      schema: {
        params: z.object({ hash: z.string().regex(TX_HASH) }),
      },
    },
    async (req) => {
      const { hash } = req.params as { hash: string };
      // Defensive only: the params schema rejects a non-hex hash before the
      // handler runs, so this branch cannot be reached through the API.
      /* v8 ignore next 3 */
      if (!TX_HASH.test(hash)) {
        throw new ApiError(400, 'invalid_query', 'Invalid transaction hash');
      }

      const events = await contractEventRepository.listEventsByTransaction(hash.toLowerCase());

      return {
        txHash: hash.toLowerCase(),
        total: events.length,
        events: events.map((event) => ({
          id: event.id,
          contract: event.contract,
          name: event.name,
          ledger: event.ledger,
          txHash: event.txHash,
          closedAt: event.closedAt,
          data: parseEventData(event.data),
        })),
      };
    },
  );
}

function parseEventData(data: string): unknown {
  try {
    return JSON.parse(data);
  } catch {
    return null;
  }
}
