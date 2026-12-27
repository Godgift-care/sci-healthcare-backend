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
