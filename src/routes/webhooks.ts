import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import { MIN_WEBHOOK_SECRET_LENGTH, WEBHOOK_ENDPOINTS } from '../env.js';
import { decodeCursor, encodeCursor, nextPageLink } from '../lib/cursor.js';
import { ApiError } from '../lib/errors.js';
import { LIST_ROUTE_RATE_LIMIT } from '../lib/rate-limits.js';
import { sendTestWebhook, UnsafeWebhookTestUrlError } from '../lib/webhook-test.js';
import {
  endpointLabel,
  listFailedWebhookDeliveries,
  retryFailedWebhookDelivery,
  webhookDeliveryStats,
} from '../lib/webhooks.js';
import {
  serialiseSubscription,
  type WebhookSubscriptionRow,
} from '../lib/webhook-subscriptions.js';
import {
  createWebhookSubscription,
  deleteWebhookSubscription,
  findWebhookSubscription,
  listDeliveriesForUrls,
  listWebhookSubscriptions,
  updateWebhookSubscription,
} from '../repositories/webhooks.js';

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

const historyQuery = z.object({
  limit: z.coerce.number().int().min(1).max(100).default(20),
  cursor: z.string().min(1).max(256).optional(),
});

/** The delivery outcome an integrator cares about, derived from timestamps. */
function deliveryStatus(row: { deliveredAt: Date | null; abandonedAt: Date | null }): string {
  if (row.deliveredAt !== null) return 'delivered';
  if (row.abandonedAt !== null) return 'abandoned';
  return 'pending';
}

const idParams = z.object({ id: z.string().min(1).max(128) });

const listQuery = z.object({
  active: z.enum(['true', 'false']).optional(),
  limit: z.coerce.number().int().min(1).max(100).default(50),
  offset: z.coerce.number().int().min(0).default(0),
});

const httpUrl = z
  .string()
  .url()
  .max(2048)
  .refine(
    (value) => {
      try {
        const url = new URL(value);
        return url.protocol === 'http:' || url.protocol === 'https:';
      } catch {
        return false;
      }
    },
    { message: 'url must be an http(s) URL' },
  );

const eventsField = z.array(z.string().min(1).max(64)).max(50).nullable().optional();
const secretField = z.string().min(MIN_WEBHOOK_SECRET_LENGTH).max(512).nullable().optional();
const providerField = z.string().min(1).max(128).nullable().optional();

const createBody = z
  .object({
    url: httpUrl,
    secret: secretField,
    events: eventsField,
    provider: providerField,
    active: z.boolean().optional(),
  })
  .strict();

const updateBody = z
  .object({
    url: httpUrl.optional(),
    secret: secretField,
    events: eventsField,
    provider: providerField,
    active: z.boolean().optional(),
  })
  .strict();

const testBody = z
  .object({
    url: httpUrl,
    secret: z.string().min(MIN_WEBHOOK_SECRET_LENGTH).max(512).optional(),
    event: z.string().min(1).max(64).optional(),
  })
  .strict();

function parseOrThrow<T>(schema: z.ZodType<T>, input: unknown, message: string): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ApiError(400, 'bad_request', message, parsed.error.issues);
  }
  return parsed.data;
}

function parseQueryOrThrow<T>(schema: z.ZodType<T>, input: unknown): T {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    throw new ApiError(400, 'invalid_query', 'Invalid query parameters', parsed.error.issues);
  }
  return parsed.data;
}

function eventsJson(events: string[] | null | undefined): string | null | undefined {
  if (events === undefined) return undefined;
  return events === null ? null : JSON.stringify(events);
}

function isUniqueViolation(err: unknown): boolean {
  return (err as { code?: unknown } | null)?.code === 'P2002';
}

function sendDeleted(reply: FastifyReply, row: WebhookSubscriptionRow) {
  return reply.code(200).send({ ...serialiseSubscription(row), deleted: true });
}

const LIST_DESCRIPTION =
  'Lists the webhook subscriptions configured for the management UI. A disabled ' +
  'subscription is returned too unless `active=false` or `active=true` filters it. ' +
  'Secrets are write-only: each row reports `hasSecret` rather than the key.';

const CREATE_DESCRIPTION =
  'Creates a webhook subscription. The URL must be unique; a per-subscription ' +
  '`secret` signs deliveries to that URL, and omitting it uses the deployment ' +
  '`WEBHOOK_SECRETS` / `WEBHOOK_SECRET`. `events: null` (or omitted) receives all events.';

function subscriptionListHandler() {
  return async (req: { query: unknown }) => {
    const { active, limit, offset } = parseQueryOrThrow(listQuery, req.query);
    const { rows, total } = await listWebhookSubscriptions({
      active: active === undefined ? undefined : active === 'true',
      limit,
      offset,
    });
    return { total, limit, offset, subscriptions: rows.map(serialiseSubscription) };
  };
}

function subscriptionGetHandler() {
  return async (req: { params: unknown }) => {
    const { id } = parseOrThrow(idParams, req.params, 'Invalid subscription id');
    const row = await findWebhookSubscription(id);
    if (!row) {
      throw new ApiError(404, 'webhook_subscription_not_found', 'Webhook subscription not found');
    }
    return serialiseSubscription(row);
  };
}

function subscriptionCreateHandler() {
  return async (req: { body: unknown }, reply: FastifyReply) => {
    const body = parseOrThrow(createBody, req.body, 'Invalid webhook subscription');
    try {
      const row = await createWebhookSubscription({
        url: body.url,
        secret: body.secret ?? null,
        events: eventsJson(body.events ?? null) ?? null,
        provider: body.provider ?? null,
        active: body.active ?? true,
      });
      return reply.code(201).send(serialiseSubscription(row));
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ApiError(
          409,
          'webhook_subscription_exists',
          'A webhook subscription already exists for this URL',
        );
      }
      throw err;
    }
  };
}

function subscriptionUpdateHandler() {
  return async (req: { params: unknown; body: unknown }) => {
    const { id } = parseOrThrow(idParams, req.params, 'Invalid subscription id');
    const body = parseOrThrow(updateBody, req.body, 'Invalid webhook subscription update');
    const existing = await findWebhookSubscription(id);
    if (!existing) {
      throw new ApiError(404, 'webhook_subscription_not_found', 'Webhook subscription not found');
    }

    try {
      const row = await updateWebhookSubscription(id, {
        ...(body.url !== undefined ? { url: body.url } : {}),
        ...(body.secret !== undefined ? { secret: body.secret } : {}),
        ...(body.events !== undefined ? { events: eventsJson(body.events) ?? null } : {}),
        ...(body.provider !== undefined ? { provider: body.provider } : {}),
        ...(body.active !== undefined ? { active: body.active } : {}),
      });
      return serialiseSubscription(row);
    } catch (err) {
      if (isUniqueViolation(err)) {
        throw new ApiError(
          409,
          'webhook_subscription_exists',
          'A webhook subscription already exists for this URL',
        );
      }
      throw err;
    }
  };
}

function subscriptionDeleteHandler() {
  return async (req: { params: unknown }, reply: FastifyReply) => {
    const { id } = parseOrThrow(idParams, req.params, 'Invalid subscription id');
    const row = await findWebhookSubscription(id);
    if (!row) {
      throw new ApiError(404, 'webhook_subscription_not_found', 'Webhook subscription not found');
    }
    await deleteWebhookSubscription(id);
    return sendDeleted(reply, row);
  };
}

function registerCrud(scope: FastifyInstance, prefix: string, hide: boolean) {
  const hidden = hide ? { hide: true as const } : {};

  scope.get(
    prefix,
    {
      config: { rateLimit: LIST_ROUTE_RATE_LIMIT },
      schema: { ...hidden, summary: 'List webhook subscriptions', description: LIST_DESCRIPTION },
    },
    subscriptionListHandler(),
  );

  scope.post(
    prefix,
    {
      schema: {
        ...hidden,
        summary: 'Create a webhook subscription',
        description: CREATE_DESCRIPTION,
      },
    },
    subscriptionCreateHandler(),
  );

  scope.get(
    `${prefix}/:id`,
    {
      schema: {
        ...hidden,
        summary: 'Get one webhook subscription',
        description: 'Returns one subscription by id, or 404 `webhook_subscription_not_found`.',
      },
    },
    subscriptionGetHandler(),
  );

  const update = subscriptionUpdateHandler();
  const updateSchema = {
    ...hidden,
    summary: 'Update a webhook subscription',
    description:
      'Partially updates a subscription. Omitted fields stay unchanged; send `null` for ' +
      '`secret`, `events` or `provider` to clear the field. A duplicate URL is 409.',
  };
  scope.patch(`${prefix}/:id`, { schema: updateSchema }, update);
  scope.put(`${prefix}/:id`, { schema: { ...updateSchema, hide: true } }, update);

  scope.delete(
    `${prefix}/:id`,
    {
      schema: {
        ...hidden,
        summary: 'Delete a webhook subscription',
        description: 'Deletes the subscription and returns the deleted row with `deleted: true`.',
      },
    },
    subscriptionDeleteHandler(),
  );
}

/**
 * Webhook subscription management and test-delivery endpoints (#488, #490).
 *
 * These are the only write routes in the read-only API surface: they manage
 * delivery configuration rather than protocol state, and never touch the
 * ledger projection. The canonical resource is `/webhooks/subscriptions`;
 * `/webhooks` is a hidden alias for older UI drafts. Delivery analytics and
 * the dead-letter inspector/retry (#445, #446) live alongside.
 */
export function webhookRoutes(app: FastifyInstance): void {
  registerCrud(app, '/webhooks/subscriptions', false);
  registerCrud(app, '/webhooks', true);

  /**
   * Webhook delivery history for the integrator that owns the endpoint (#411).
   *
   * The API key name in `API_KEY_HASHES` is the tenant identity. An endpoint
   * is owned by the integrator named in `WEBHOOK_ENDPOINTS` (`integrator`,
   * with `name`/`tenant`/`owner`/`apiKey` accepted as aliases); a caller only
   * ever sees rows whose `url` is one of its own endpoints. Missing or unknown
   * keys are rejected, and a valid key with no endpoints gets an empty page
   * rather than another tenant's rows.
   */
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

      const { limit, cursor } = parseQueryOrThrow(historyQuery, req.query);
      const ownedUrls = WEBHOOK_ENDPOINTS.filter(
        (endpoint) => endpoint.integrator === integrator,
      ).map((endpoint) => endpoint.url);
      if (ownedUrls.length === 0) {
        return { limit, nextCursor: null, deliveries: [] };
      }

      let after: { createdAt: Date; id: string } | undefined;
      if (cursor !== undefined) {
        const decoded = decodeCursor(cursor);
        const at = decoded ? new Date(decoded.createdAt) : null;
        if (!decoded || !at || Number.isNaN(at.getTime())) {
          throw new ApiError(400, 'invalid_cursor', 'Invalid cursor');
        }
        after = { createdAt: at, id: decoded.id };
      }

      const rows = await listDeliveriesForUrls(ownedUrls, limit + 1, after);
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

  /** Per-subscription delivery analytics for dashboard data (#445). */
  app.get('/webhooks/deliveries/stats', async (req) => {
    const { days } = parseQueryOrThrow(statsQuery, req.query);
    return webhookDeliveryStats({ days });
  });

  /** Abandoned deliveries, newest first: the dead-letter inspector (#446). */
  app.get('/webhooks/deliveries/failed', async (req) => {
    return listFailedWebhookDeliveries(parseQueryOrThrow(failedQuery, req.query));
  });

  /** Requeue one abandoned delivery for the dispatcher (#446). */
  app.post(
    '/webhooks/deliveries/:id/retry',
    {
      schema: { params: retryParams },
    },
    async (req) => {
      const { id } = parseOrThrow(retryParams, req.params, 'Invalid delivery id');
      const result = await retryFailedWebhookDelivery(id);
      if (result.status === 'not_found') {
        throw new ApiError(404, 'webhook_delivery_not_found', 'Webhook delivery not found');
      }
      if (result.status === 'not_failed') {
        throw new ApiError(
          409,
          'webhook_delivery_not_failed',
          'Only abandoned webhook deliveries can be retried',
        );
      }
      return {
        id: result.id,
        status: 'queued',
        attempts: 0,
        nextAttemptAt: result.nextAttemptAt,
      };
    },
  );

  app.post(
    '/webhooks/test',
    {
      schema: {
        summary: 'Send a sample webhook event',
        description:
          'Posts a signed sample event (`ping` by default) to the given URL using the same ' +
          'signature and delivery headers as a real delivery, so an integrator can verify ' +
          'signature handling before going live. Private and loopback destinations are refused ' +
          'unless WEBHOOK_ALLOW_PRIVATE=true. The response reports what the receiver answered.',
      },
    },
    async (req, reply) => {
      const body = parseOrThrow(testBody, req.body, 'Invalid webhook test request');
      try {
        const result = await sendTestWebhook({
          url: body.url,
          ...(body.secret !== undefined ? { secret: body.secret } : {}),
          ...(body.event !== undefined ? { event: body.event } : {}),
        });
        return reply.code(200).send(result);
      } catch (err) {
        if (err instanceof UnsafeWebhookTestUrlError) {
          throw new ApiError(400, 'invalid_url', `Webhook URL is not allowed: ${err.message}`);
        }
        throw err;
      }
    },
  );
}
