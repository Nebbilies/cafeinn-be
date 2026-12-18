import { z } from 'zod';
import type { Prisma } from '../../generated/prisma/client.ts';
import type { AuditRow } from './audit-logs.repository.ts';
import {
  auditArtistDetails, auditCashierDetails, auditCheckInDetails, auditDiningTableDetails,
  auditEntityId, auditFailureDetails, auditOrderCreatedDetails, auditOrderItemsChangedDetails,
  auditOutput, auditProgramDetails,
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
  switch (action) {
    case 'ROOM_EXTENDED':
      return auditRoomExtendedDetails;
    case 'ROOM_MOVED':
      return auditRoomMovedDetails;
    case 'SHIFT_OPENED':
    case 'SHIFT_CLOSED':
      return auditCashierDetails;
    case 'SHIFT_CASH_MOVEMENT_RECORDED':
      return auditShiftCashMovementDetails;
    case 'CHECKIN_RECORDED':
      return auditCheckInDetails;
    case 'PAYMENT_MISMATCH':
    case 'REFUND_REJECTED':
      return auditFailureDetails;
    case 'TABLE_RELEASED':
      return auditTableReleasedDetails;
    case 'ORDER_CREATED':
      return auditOrderCreatedDetails;
    case 'ORDER_ITEMS_CHANGED':
      return auditOrderItemsChangedDetails;
    case 'RECORD_CREATED':
    case 'RECORD_UPDATED':
    case 'RECORD_DELETED':
    case 'RECORD_SOFT_DELETED':
      switch (entityType) {
        case 'programs':
          return auditProgramDetails;
        case 'artist':
          return auditArtistDetails;
        case 'service_areas':
          return auditServiceAreaDetails;
        case 'dining_tables':
          return auditDiningTableDetails;
        default:
          return auditSafeDetails;
      }
    default:
      return auditSafeDetails;
  }
}
