import { randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';
import type { FastifyInstance, FastifyReply } from 'fastify';
import { z } from 'zod';

import { prisma } from '../db.js';
import { MIN_WEBHOOK_SECRET_LENGTH } from '../env.js';
import { ApiError } from '../lib/errors.js';
import { LIST_ROUTE_RATE_LIMIT } from '../lib/rate-limits.js';
import { sendTestWebhook, UnsafeWebhookTestUrlError } from '../lib/webhook-test.js';
import {
  serialiseSubscription,
  type WebhookSubscriptionRow,
} from '../lib/webhook-subscriptions.js';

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
    const where: Prisma.WebhookSubscriptionWhereInput =
      active === undefined ? {} : { active: active === 'true' };
    const [rows, total] = await Promise.all([
      prisma.webhookSubscription.findMany({
        where,
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: offset,
        take: limit,
      }),
      prisma.webhookSubscription.count({ where }),
    ]);
    return { total, limit, offset, subscriptions: rows.map(serialiseSubscription) };
  };
}

function subscriptionGetHandler() {
  return async (req: { params: unknown }) => {
    const { id } = parseOrThrow(idParams, req.params, 'Invalid subscription id');
    const row = await prisma.webhookSubscription.findUnique({ where: { id } });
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
      const row = await prisma.webhookSubscription.create({
        data: {
          id: randomUUID(),
          url: body.url,
          secret: body.secret ?? null,
          events: eventsJson(body.events ?? null) ?? null,
          provider: body.provider ?? null,
          active: body.active ?? true,
        },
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
    const existing = await prisma.webhookSubscription.findUnique({ where: { id } });
    if (!existing) {
      throw new ApiError(404, 'webhook_subscription_not_found', 'Webhook subscription not found');
    }

    const data: Prisma.WebhookSubscriptionUpdateInput = {};
    if (body.url !== undefined) data.url = body.url;
    if (body.secret !== undefined) data.secret = body.secret;
    if (body.events !== undefined) {
      data.events = body.events === null ? null : JSON.stringify(body.events);
    }
    if (body.provider !== undefined) data.provider = body.provider;
    if (body.active !== undefined) data.active = body.active;

    try {
      const row = await prisma.webhookSubscription.update({ where: { id }, data });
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
    const row = await prisma.webhookSubscription.findUnique({ where: { id } });
    if (!row) {
      throw new ApiError(404, 'webhook_subscription_not_found', 'Webhook subscription not found');
    }
    await prisma.webhookSubscription.delete({ where: { id } });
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
 * `/webhooks` is a hidden alias for older UI drafts.
 */
export function webhookRoutes(app: FastifyInstance): void {
  registerCrud(app, '/webhooks/subscriptions', false);
  registerCrud(app, '/webhooks', true);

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
