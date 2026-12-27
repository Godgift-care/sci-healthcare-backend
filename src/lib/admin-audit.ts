import { randomUUID } from 'node:crypto';

import type { Prisma, PrismaClient } from '@prisma/client';

import type { DecodedEvent } from '../stellar/events.js';

type Db = Prisma.TransactionClient | PrismaClient;

/** Input for one row of the admin audit trail (#436). */
export type AdminActionInput = {
  /** Deterministic id for indexer events; generated when omitted. */
  id?: string;
  action: string;
  actor?: string | null;
  target?: string | null;
  details?: Record<string, unknown>;
  ledger?: number | null;
  txHash?: string | null;
  occurredAt?: Date;
};

/**
 * Appends one admin action to the audit log. An indexer event passes
 * `id: event:<on-chain id>` so replaying the same ledger upserts the same
 * row instead of adding a duplicate.
 */
export async function recordAdminAction(db: Db, input: AdminActionInput) {
  const id = input.id ?? randomUUID();
  const data = {
    action: input.action,
    actor: input.actor ?? null,
    target: input.target ?? null,
    details: JSON.stringify(input.details ?? {}),
    ledger: input.ledger ?? null,
    txHash: input.txHash ?? null,
    occurredAt: input.occurredAt ?? new Date(),
  };
  return db.adminAuditLog.upsert({
    where: { id },
    create: { id, ...data },
    update: data,
  });
}

/**
 * Records an indexer-observed admin action, anchored to the on-chain event so
 * it is replay-idempotent and carries the ledger and transaction hash.
 */
export async function recordEventAdminAction(
  db: Db,
  e: DecodedEvent,
  action: string,
  options: {
    actor?: string | null;
    target?: string | null;
    details?: Record<string, unknown>;
  } = {},
) {
  return recordAdminAction(db, {
    id: `event:${e.id}`,
    action,
    actor: options.actor ?? null,
    target: options.target ?? null,
    details: { event: e.name, ...(options.details ?? {}) },
    ledger: e.ledger,
    txHash: e.txHash || null,
    occurredAt: e.ledgerClosedAt,
  });
}
