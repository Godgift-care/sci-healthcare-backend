import type { Prisma } from '@prisma/client';

import { prisma } from '../db.js';

/**
 * Structured, append-only audit log for operational actions (#385).
 *
 * Every entry records who did what and when. Details are JSON so an operator
 * can query or display them without parsing free-form prose. Secrets and
 * patient references must never be put in `details`.
 */

/** Stable action names written by the backend. */
export const AUDIT_ACTIONS = {
  INDEXER_PAUSE: 'indexer.pause',
  INDEXER_RESUME: 'indexer.resume',
  MAINTENANCE_ENABLED: 'maintenance.enabled',
  MAINTENANCE_DISABLED: 'maintenance.disabled',
  SECRETS_ROTATED: 'secrets.rotated',
  RECONCILE_RUN: 'reconcile.run',
  FAILED_EVENTS_RETRY: 'failed_events.retry',
} as const;

export type AuditAction = (typeof AUDIT_ACTIONS)[keyof typeof AUDIT_ACTIONS] | (string & {});

export type AuditEntryInput = {
  action: AuditAction;
  actor?: string;
  target?: string | null;
  details?: Record<string, unknown> | null;
};

export type AuditEntry = {
  id: number;
  action: string;
  actor: string;
  target: string | null;
  details: Record<string, unknown> | null;
  createdAt: string;
};

/** Who is running an operator command or process. */
export function resolveAuditActor(): string {
  const explicit = process.env.AUDIT_ACTOR?.trim();
  if (explicit) return explicit;
  const user = process.env.USER ?? process.env.LOGNAME;
  if (user?.trim()) return user.trim();
  return 'system';
}

/**
 * Appends one audit entry. There is deliberately no update or delete helper:
 * the log is immutable, and the database client extension rejects those
 * operations on `AuditLog`.
 */
export async function recordAudit(
  entry: AuditEntryInput,
  db: Pick<Prisma.TransactionClient, 'auditLog'> = prisma,
): Promise<AuditEntry> {
  const row = await db.auditLog.create({
    data: {
      action: entry.action,
      actor: entry.actor?.trim() || resolveAuditActor(),
      target: entry.target ?? null,
      details: entry.details ? JSON.stringify(entry.details) : null,
    },
  });
  return toAuditEntry(row);
}

function toAuditEntry(row: {
  id: number;
  action: string;
  actor: string;
  target: string | null;
  details: string | null;
  createdAt: Date;
}): AuditEntry {
  let details: Record<string, unknown> | null = null;
  if (row.details !== null) {
    try {
      const parsed: unknown = JSON.parse(row.details);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        details = parsed as Record<string, unknown>;
      }
    } catch {
      details = null;
    }
  }
  return {
    id: row.id,
    action: row.action,
    actor: row.actor,
    target: row.target,
    details,
    createdAt: row.createdAt.toISOString(),
  };
}

export type AuditQuery = {
  action?: string;
  actor?: string;
  target?: string;
  since?: Date;
  before?: Date;
  limit?: number;
};

/** Reads recent audit entries, newest first, for operators and scripts. */
export async function listAuditEntries(query: AuditQuery = {}): Promise<AuditEntry[]> {
  const where: Prisma.AuditLogWhereInput = {};
  if (query.action !== undefined) where.action = query.action;
  if (query.actor !== undefined) where.actor = query.actor;
  if (query.target !== undefined) where.target = query.target;
  if (query.since !== undefined || query.before !== undefined) {
    where.createdAt = {
      ...(query.since !== undefined ? { gte: query.since } : {}),
      ...(query.before !== undefined ? { lt: query.before } : {}),
    };
  }
  const limit = Math.min(Math.max(query.limit ?? 50, 1), 500);
  const rows = await prisma.auditLog.findMany({
    where,
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    take: limit,
  });
  return rows.map(toAuditEntry);
}

/**
 * Records startup state when it differs from the last recorded state, so a
 * restart with unchanged configuration does not flood the audit log.
 */
export async function recordStateChange(
  action: AuditAction,
  target: string,
  details: Record<string, unknown>,
  actor = resolveAuditActor(),
): Promise<boolean> {
  const latest = await prisma.auditLog.findFirst({
    where: { target },
    orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
    select: { action: true, details: true },
  });
  let previousDetails: Record<string, unknown> | null = null;
  if (latest?.details) {
    try {
      const parsed: unknown = JSON.parse(latest.details);
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        previousDetails = parsed as Record<string, unknown>;
      }
    } catch {
      previousDetails = null;
    }
  }
  const stable = (value: Record<string, unknown> | null): string =>
    JSON.stringify(
      Object.fromEntries(Object.entries(value ?? {}).sort(([a], [b]) => a.localeCompare(b))),
    );
  if (latest?.action === action && stable(previousDetails) === stable(details)) return false;
  await recordAudit({ action, actor, target, details });
  return true;
}
