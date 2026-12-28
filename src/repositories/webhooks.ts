import { randomUUID } from 'node:crypto';

import type { Prisma } from '@prisma/client';

import { prisma } from '../db.js';
import type { WebhookSubscriptionRow } from '../lib/webhook-subscriptions.js';

export type SubscriptionListQuery = {
  active?: boolean | undefined;
  limit: number;
  offset: number;
};

/** One page of subscriptions, newest first, with the total row count. */
export async function listWebhookSubscriptions(
  query: SubscriptionListQuery,
): Promise<{ rows: WebhookSubscriptionRow[]; total: number }> {
  const where: Prisma.WebhookSubscriptionWhereInput =
    query.active === undefined ? {} : { active: query.active };
  const [rows, total] = await Promise.all([
    prisma.webhookSubscription.findMany({
      where,
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
      skip: query.offset,
      take: query.limit,
    }),
    prisma.webhookSubscription.count({ where }),
  ]);
  return { rows, total };
}

export function findWebhookSubscription(id: string): Promise<WebhookSubscriptionRow | null> {
  return prisma.webhookSubscription.findUnique({ where: { id } });
}

export type NewWebhookSubscription = {
  url: string;
  secret: string | null;
  events: string | null;
  provider: string | null;
  active: boolean;
};

export function createWebhookSubscription(data: NewWebhookSubscription) {
  return prisma.webhookSubscription.create({
    data: { id: randomUUID(), ...data },
  });
}

export type WebhookSubscriptionUpdate = {
  url?: string | undefined;
  secret?: string | null | undefined;
  events?: string | null | undefined;
  provider?: string | null | undefined;
  active?: boolean | undefined;
};

export function updateWebhookSubscription(id: string, input: WebhookSubscriptionUpdate) {
  const data: Prisma.WebhookSubscriptionUpdateInput = {};
  if (input.url !== undefined) data.url = input.url;
  if (input.secret !== undefined) data.secret = input.secret;
  if (input.events !== undefined) data.events = input.events;
  if (input.provider !== undefined) data.provider = input.provider;
  if (input.active !== undefined) data.active = input.active;
  return prisma.webhookSubscription.update({ where: { id }, data });
}

export function deleteWebhookSubscription(id: string) {
  return prisma.webhookSubscription.delete({ where: { id } });
}

/** One delivery row as the integrator history route (#411) reports it. */
export type DeliveryHistoryRow = {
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

/**
 * Deliveries to the given endpoint URLs, newest first, after an optional
 * keyset position. Callers pass only the URLs the caller owns.
 */
export async function listDeliveriesForUrls(
  urls: readonly string[],
  take: number,
  after?: { createdAt: Date; id: string },
): Promise<DeliveryHistoryRow[]> {
  if (urls.length === 0) return [];
  return prisma.webhookDelivery.findMany({
    where: {
      url: { in: [...urls] },
      ...(after
        ? {
            OR: [
              { createdAt: { lt: after.createdAt } },
              { createdAt: after.createdAt, id: { lt: after.id } },
            ],
          }
        : {}),
    },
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
    take,
  });
}
