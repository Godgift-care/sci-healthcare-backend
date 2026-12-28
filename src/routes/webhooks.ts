import type { FastifyInstance } from 'fastify';
import { z } from 'zod';

import { WEBHOOKS_ENABLED } from '../env.js';
import {
  listFailedWebhookDeliveries,
  retryFailedWebhookDelivery,
  webhookDeliveryStats,
  webhookSubscriptions,
} from '../lib/webhooks.js';

const statsQuery = z.object({
  /** Reporting window in days, clamped by the helper to 1..365. */
  days: z.coerce.number().int().min(1).max(365).default(7),
});

const failedQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const retryParams = z.object({
  id: z.string().min(1).max(128),
});

/**
 * Webhook operations for integrators and operators.
 *
 * Subscriptions stay operator-configured through `WEBHOOK_ENDPOINTS` (the
 * service is read-only and holds no accounts), so this API exposes what is
 * configured, how deliveries are performing, and a controlled way to inspect
 * and requeue dead letters. Secrets never leave the server.
 */
export function webhookRoutes(app: FastifyInstance): void {
  /** The configured subscriptions with their event and clinic filters (#444). */
  app.get('/webhooks/subscriptions', () => {
    const subscriptions = webhookSubscriptions();
    return {
      enabled: WEBHOOKS_ENABLED,
      total: subscriptions.length,
      subscriptions,
    };
  });

  /** Per-subscription delivery analytics for dashboard data (#445). */
  app.get('/webhooks/deliveries/stats', async (req, reply) => {
    const parsed = statsQuery.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_query', issues: parsed.error.issues });
    }
    return webhookDeliveryStats({ days: parsed.data.days });
  });

  /** Abandoned deliveries, newest first: the dead-letter inspector (#446). */
  app.get('/webhooks/deliveries/failed', async (req, reply) => {
    const parsed = failedQuery.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send({ error: 'invalid_query', issues: parsed.error.issues });
    }
    return listFailedWebhookDeliveries(parsed.data);
  });

  /** Requeue one abandoned delivery for the dispatcher (#446). */
  app.post(
    '/webhooks/deliveries/:id/retry',
    {
      schema: { params: retryParams },
    },
    async (req, reply) => {
      const parsed = retryParams.safeParse(req.params);
      if (!parsed.success) {
        return reply.code(400).send({ error: 'invalid_query', issues: parsed.error.issues });
      }
      const result = await retryFailedWebhookDelivery(parsed.data.id);
      if (result.status === 'not_found') {
        return reply
          .code(404)
          .send({ error: 'webhook_delivery_not_found', message: 'Webhook delivery not found' });
      }
      if (result.status === 'not_failed') {
        return reply.code(409).send({
          error: 'webhook_delivery_not_failed',
          message: 'Only abandoned webhook deliveries can be retried',
        });
      }
      return {
        id: result.id,
        status: 'queued',
        attempts: 0,
        nextAttemptAt: result.nextAttemptAt,
      };
    },
  );
}
