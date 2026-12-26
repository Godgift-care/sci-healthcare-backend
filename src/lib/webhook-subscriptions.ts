import type { Prisma } from '@prisma/client';

import { prisma } from '../db.js';
import { WEBHOOK_SECRETS, type WebhookEndpoint } from '../env.js';

/**
 * A subscription row as served by the CRUD endpoints and consumed by the
 * outbox. `secret` is deliberately never returned by the API; callers only
 * learn whether one is set.
 */
export type WebhookSubscriptionRow = {
  id: string;
  url: string;
  secret: string | null;
  events: string | null;
  provider: string | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
};

export type WebhookSubscriptionView = {
  id: string;
  url: string;
  events: string[] | null;
  provider: string | null;
  active: boolean;
  hasSecret: boolean;
  createdAt: string;
  updatedAt: string;
};

/** Parses the stored JSON array of event names, or null for "all events". */
export function parseSubscriptionEvents(raw: string | null): string[] | null {
  if (raw === null || raw.trim() === '') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) return null;
    const events = parsed.filter((value): value is string => typeof value === 'string');
    return events.length > 0 ? events : null;
  } catch {
    return null;
  }
}

/** The public shape of a subscription: the secret is reduced to a boolean. */
export function serialiseSubscription(row: WebhookSubscriptionRow): WebhookSubscriptionView {
  return {
    id: row.id,
    url: row.url,
    events: parseSubscriptionEvents(row.events),
    provider: row.provider,
    active: row.active,
    hasSecret: row.secret !== null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/** Converts a stored row into the delivery target the outbox expects. */
export function subscriptionEndpoint(row: WebhookSubscriptionRow): WebhookEndpoint | null {
  const secrets = row.secret !== null ? [row.secret] : WEBHOOK_SECRETS;
  if (secrets.length === 0) return null;
  return {
    url: row.url,
    secrets,
    events: parseSubscriptionEvents(row.events),
    provider: row.provider,
  };
}

/** Active subscriptions ready to be combined with the configured endpoints. */
export async function activeSubscriptionEndpoints(
  tx: Prisma.TransactionClient | typeof prisma = prisma,
): Promise<WebhookEndpoint[]> {
  const rows = await tx.webhookSubscription.findMany({ where: { active: true } });
  return rows
    .map((row) => subscriptionEndpoint(row))
    .filter((endpoint): endpoint is WebhookEndpoint => endpoint !== null);
}
