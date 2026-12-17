import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.ts';
import type { AuditRow } from './audit-logs.repository.ts';
import {
  auditArtistDetails, auditCashierDetails, auditCheckInDetails, auditDiningTableDetails,
  auditEntityId, auditFailureDetails, auditOutput, auditProgramDetails,
  auditRoomExtendedDetails, auditRoomMovedDetails, auditSafeDetails, auditServiceAreaDetails,
  auditShiftCashMovementDetails, auditTableReleasedDetails,
} from './audit-logs.schema.ts';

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
  const summary = auditSummary(row);
  const parsed = detailSchema(row).safeParse(row.details);
  if (parsed.success && Object.keys(parsed.data).length > 0) return { ...summary, details: parsed.data };
  return { ...summary, details: null };
}

function detailSchema({ action, entityType }: AuditRow) {
  if (action === 'ROOM_EXTENDED') return auditRoomExtendedDetails;
  if (action === 'ROOM_MOVED') return auditRoomMovedDetails;
  if (action === 'SHIFT_OPENED' || action === 'SHIFT_CLOSED') return auditCashierDetails;
  if (action === 'SHIFT_CASH_MOVEMENT_RECORDED') return auditShiftCashMovementDetails;
  if (action === 'CHECKIN_RECORDED') return auditCheckInDetails;
  if (action === 'PAYMENT_MISMATCH' || action === 'REFUND_REJECTED') return auditFailureDetails;
  if (action === 'TABLE_RELEASED') return auditTableReleasedDetails;
  if (
    action === 'RECORD_CREATED' ||
    action === 'RECORD_UPDATED' ||
    action === 'RECORD_DELETED' ||
    action === 'RECORD_SOFT_DELETED'
  ) {
    if (entityType === 'programs') return auditProgramDetails;
    if (entityType === 'artist') return auditArtistDetails;
    if (entityType === 'service_areas') return auditServiceAreaDetails;
    if (entityType === 'dining_tables') return auditDiningTableDetails;
  }
  return auditSafeDetails;
}
