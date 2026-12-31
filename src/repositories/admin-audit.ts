import type { Prisma } from '@prisma/client';

import { listPrisma as prisma } from '../db.js';

export type AdminAuditFilter = { action?: string };

export type AdminAuditPosition = { occurredAt: Date; id: string };

function auditWhere(filter: AdminAuditFilter): Prisma.AdminAuditLogWhereInput {
  return filter.action ? { action: filter.action } : {};
}

/** Newest first, keyset-paginated on `(occurredAt, id)`. */
export function listAdminAuditAfter(
  filter: AdminAuditFilter,
  after: AdminAuditPosition,
  take: number,
) {
  return prisma.adminAuditLog.findMany({
    where: {
      ...auditWhere(filter),
      OR: [
        { occurredAt: { lt: after.occurredAt } },
        { occurredAt: after.occurredAt, id: { lt: after.id } },
      ],
    },
    orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
    take,
  });
}

export function listAdminAudit(filter: AdminAuditFilter, page: { take: number; skip: number }) {
  return prisma.adminAuditLog.findMany({
    where: auditWhere(filter),
    orderBy: [{ occurredAt: 'desc' }, { id: 'desc' }],
    take: page.take,
    skip: page.skip,
  });
}

export function countAdminAudit(filter: AdminAuditFilter): Promise<number> {
  return prisma.adminAuditLog.count({ where: auditWhere(filter) });
}
