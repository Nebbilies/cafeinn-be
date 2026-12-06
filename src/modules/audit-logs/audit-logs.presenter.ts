import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.ts';
import type { AuditRow } from './audit-logs.repository.ts';
import { auditEntityId, auditOutput, auditSafeDetails } from './audit-logs.schema.ts';

const referenceId = z.union([z.int().positive(), auditEntityId]);
const auditKey = z.object({ id: referenceId.optional(), program_id: referenceId.optional() });

export function auditSummary(row: AuditRow): z.output<typeof auditOutput> {
  const key = auditKey.safeParse(row.entityKey);
  const reference = key.data?.id ?? key.data?.program_id;
  return {
    id: row.id.toString(),
    createdAt: row.createdAt.toISOString(),
    actor: row.employee,
    action: row.action,
    entityType: row.entityType,
    entityId: reference === undefined ? null : String(reference),
  };
}

export function auditDetail(row: AuditRow & { details: Prisma.JsonValue }) {
  const parsed = auditSafeDetails.safeParse(row.details);
  const details = parsed.success && Object.keys(parsed.data).length ? parsed.data : null;
  return { ...auditSummary(row), details };
}
