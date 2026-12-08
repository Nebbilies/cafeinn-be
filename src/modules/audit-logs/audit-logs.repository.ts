import { pageOffset } from '../../common/pagination.ts';
import type { Transaction } from '../../database/transaction.ts';
import type { Prisma } from '../../generated/prisma/client.ts';
import type { AuditFilters, AuditList } from './audit-logs.schema.ts';
import { MAX_AUDIT_EXPORT_ROWS } from './constants/audit-logs.constants.ts';

const auditSelection = {
  id: true,
  createdAt: true,
  action: true,
  entityType: true,
  entityKey: true,
  employee: { select: { id: true, fullName: true } },
} satisfies Prisma.AuditLogSelect;

export type AuditRow = Prisma.AuditLogGetPayload<{ select: typeof auditSelection }>;

function auditWhere(filters: AuditFilters): Prisma.AuditLogWhereInput {
  const where: Prisma.AuditLogWhereInput = {
    employeeId: filters.employeeId === undefined ? undefined : Number(filters.employeeId),
    action: filters.action,
    entityType: filters.entityType,
    createdAt: {
      gte: filters.from === undefined ? undefined : new Date(filters.from),
      lt: filters.to === undefined ? undefined : new Date(filters.to),
    },
  };
  if (filters.entityId !== undefined) {
    const id = Number(filters.entityId);
    where.OR = [
      { entityKey: { path: '$.id', equals: id } },
      { entityKey: { path: '$.id', equals: filters.entityId } },
      { entityKey: { path: '$.program_id', equals: id } },
    ];
  }
  return where;
}

function auditOrder(sort: AuditFilters['sort']): Prisma.AuditLogOrderByWithRelationInput[] {
  const direction = sort === 'oldest' ? 'asc' : 'desc';
  return [{ createdAt: direction }, { id: direction }];
}

export async function findAuditPage(tx: Transaction, query: AuditList) {
  const where = auditWhere(query);
  const rows = await tx.auditLog.findMany({
    select: auditSelection,
    where,
    orderBy: auditOrder(query.sort),
    skip: pageOffset(query),
    take: query.pageSize,
  });
  return { rows, count: await tx.auditLog.count({ where }) };
}

export function findAuditLog(tx: Transaction, id: bigint) {
  return tx.auditLog.findUnique({ where: { id }, select: { ...auditSelection, details: true } });
}

export function findAuditExportRows(tx: Transaction, filters: AuditFilters) {
  return tx.auditLog.findMany({
    select: auditSelection,
    where: auditWhere(filters),
    orderBy: auditOrder(filters.sort),
    take: MAX_AUDIT_EXPORT_ROWS + 1,
  });
}
