import { z } from 'zod';
import { MAX_SIGNED_BIGINT_DECIMAL, MAX_SIGNED_INT } from '../../common/constants/database-limits.constants.ts';
import { paginationQuery } from '../../common/pagination.ts';
import { instant } from '../../common/schemas/instant.schema.ts';
import { positiveIntId } from '../../common/schemas/positive-int-id.schema.ts';
import { AuditAction } from '../../generated/prisma/enums.ts';
import {
  MAX_TABLE_CODE_LENGTH,
  MAX_TABLE_SEATS,
  MIN_TABLE_SEATS,
  TABLE_OCCUPANCIES,
} from '../tables/dining-tables.constants.ts';
import { AREA_KINDS } from '../tables/service-areas.constants.ts';
import { AUDIT_SORT_ORDERS, DEFAULT_AUDIT_SORT } from './constants/audit-logs.constants.ts';

export const auditId = z.string().regex(/^[1-9]\d{0,18}$/)
  .refine((value) => value.length < MAX_SIGNED_BIGINT_DECIMAL.length || value <= MAX_SIGNED_BIGINT_DECIMAL);
export const auditEntityId = z.string().regex(/^[1-9]\d{0,15}$/)
  .refine((value) => Number.isSafeInteger(Number(value)));

export const auditFilters = {
  from: instant.optional(),
  to: instant.optional(),
  employeeId: positiveIntId.optional(),
  action: z.enum(AuditAction).optional(),
  entityType: z.string().trim().regex(/^[a-zA-Z][a-zA-Z0-9_-]{0,29}$/).optional(),
  entityId: auditEntityId.optional(),
  sort: z.enum(AUDIT_SORT_ORDERS).default(DEFAULT_AUDIT_SORT),
};

export function orderedAuditInstants({ from, to }: { from?: string; to?: string }) {
  return from === undefined || to === undefined || Date.parse(from) < Date.parse(to);
}

export const auditListQuery = paginationQuery.safeExtend(auditFilters).strict()
  .refine(orderedAuditInstants, { path: ['to'], message: 'End must be after start.' });
export const auditExportQuery = z.strictObject(auditFilters)
  .refine(orderedAuditInstants, { path: ['to'], message: 'End must be after start.' });

const auditState = z.object({
  status: z.string().regex(/^[A-Z][A-Z_]{0,29}$/).optional(),
  roles: z.array(z.enum(['ADMIN', 'EVENT_STAFF', 'SALES_STAFF'])).max(3).optional(),
  unitPrice: z.int().nonnegative().optional(),
  hourlyRate: z.int().nonnegative().optional(),
});

export const auditSafeDetails = z.object({
  before: auditState.optional(),
  after: auditState.optional(),
  amount: z.int().nonnegative().optional(),
  quantity: z.int().nonnegative().optional(),
  transactionId: z.int().positive().optional(),
  rowCount: z.int().nonnegative().optional(),
});

const roomExtensionFields = {
  oldExpectedCheckout: instant.optional(),
  newExpectedCheckout: instant.optional(),
  previous_expected_checkout_at: instant.optional(),
  expected_checkout_at: instant.optional(),
  reason: z.string().max(255).optional(),
};

const relatedId = z.int().positive().max(MAX_SIGNED_INT);
const roomReference = relatedId.optional();
const roomMoveFields = {
  oldRentalId: roomReference,
  newRentalId: roomReference,
  oldRoomId: roomReference,
  newRoomId: roomReference,
  orderId: roomReference,
  from_rental_id: roomReference,
  to_rental_id: roomReference,
  from_room_id: roomReference,
  to_room_id: roomReference,
  order_id: roomReference,
  reason: z.string().max(255).optional(),
};

export const auditRoomExtendedDetails = auditSafeDetails.extend(roomExtensionFields);
export const auditRoomMovedDetails = auditSafeDetails.extend(roomMoveFields);

const specialEventState = z.object({
  capacityLimit: z.int().positive().optional(),
  surchargePerPerson: z.int().nonnegative().optional(),
  registrationDeadline: instant.optional(),
  cancellationDeadline: instant.optional(),
  holdMinutes: z.int().positive().optional(),
  holdUntil: instant.optional(),
});
const programFields = {
  name: z.string().max(150).optional(),
  kind: z.enum(['SPECIAL', 'RECURRING']).optional(),
  areaId: relatedId.optional(),
  revision: z.int().positive().optional(),
  startsAt: instant.optional(),
  endsAt: instant.optional(),
  specialEvent: specialEventState.nullable().optional(),
};
const artistFields = { stageName: z.string().max(100).optional(), kind: z.enum(['SOLO', 'BAND']).optional() };
const serviceAreaFields = {
  name: z.string().max(100).optional(),
  kind: z.enum(AREA_KINDS).optional(),
  deleted_at: instant.nullable().optional(),
};
const diningTableFields = {
  areaId: relatedId.optional(),
  code: z.string().max(MAX_TABLE_CODE_LENGTH).optional(),
  seats: z.int().min(MIN_TABLE_SEATS).max(MAX_TABLE_SEATS).optional(),
  occupancy: z.enum(TABLE_OCCUPANCIES).optional(),
  deleted_at: instant.nullable().optional(),
};
const tableReleasedFields = {
  tableId: relatedId.optional(),
  areaId: relatedId.optional(),
  code: z.string().max(MAX_TABLE_CODE_LENGTH).optional(),
};
const programState = auditState.extend(programFields);
const artistState = auditState.extend(artistFields);
const serviceAreaState = auditState.extend(serviceAreaFields);
const diningTableState = auditState.extend(diningTableFields);
export const auditProgramDetails = auditSafeDetails.extend({ before: programState.optional(), after: programState.optional() });
export const auditArtistDetails = auditSafeDetails.extend({ before: artistState.optional(), after: artistState.optional() });
export const auditServiceAreaDetails = auditSafeDetails.extend({ before: serviceAreaState.optional(), after: serviceAreaState.optional() });
export const auditDiningTableDetails = auditSafeDetails.extend({ before: diningTableState.optional(), after: diningTableState.optional() });
export const auditTableReleasedDetails = auditDiningTableDetails.extend(tableReleasedFields);

const cashierFields = {
  openingCashAdjustment: z.int().optional(),
  openingBalance: z.int().nonnegative().optional(),
  expectedCash: z.int().optional(),
  countedCash: z.int().nonnegative().optional(),
};
const shiftCashMovementFields = {
  kind: z.enum(['CASH_IN', 'CASH_OUT']).optional(),
  reason: z.string().max(255).optional(),
};
const failureFields = { reasonCode: z.string().regex(/^[A-Z][A-Z0-9_]{0,49}$/).optional() };
const checkInFields = {
  guestCount: z.int().nonnegative().optional(),
  diningTableId: relatedId.nullable().optional(),
  source: z.enum(["BOOKING", "WALK_IN", "ALREADY_SEATED"]).optional(),
};
export const auditCashierDetails = auditSafeDetails.extend(cashierFields);
export const auditShiftCashMovementDetails = auditSafeDetails.extend(shiftCashMovementFields);
export const auditFailureDetails = auditSafeDetails.extend(failureFields);
export const auditCheckInDetails = auditSafeDetails.extend(checkInFields);

const auditOrderLine = z.object({
  id: z.int().positive(),
  menuItemId: z.int().positive(),
  quantity: z.int().nonnegative(),
  preparedQuantity: z.int().nonnegative(),
  cancelledQuantity: z.int().nonnegative(),
  unitPrice: z.int().nonnegative(),
  notes: z.string().max(255).nullable(),
});
const orderEntryFields = {
  orderId: relatedId.optional(),
  createdInShiftId: relatedId.optional(),
  serviceType: z.enum(["DINE_IN", "STUDY_ROOM", "TAKEAWAY"]).optional(),
  diningTableId: relatedId.nullable().optional(),
  roomRentalId: relatedId.nullable().optional(),
  beforeLines: z.array(auditOrderLine).optional(),
  afterLines: z.array(auditOrderLine).optional(),
  addedLines: z.array(auditOrderLine).optional(),
};
/** One line's editable state, audited before and after an unpaid line edit. */
const auditOrderLineChange = z.object({
  quantity: z.int().nonnegative(),
  notes: z.string().max(255).nullable(),
});
const orderLineEditFields = {
  orderItemId: relatedId.optional(),
  beforeLine: auditOrderLineChange.optional(),
  afterLine: auditOrderLineChange.nullable().optional(),
  deleted: z.boolean().optional(),
};
export const auditOrderCreatedDetails = auditSafeDetails.extend(orderEntryFields);
export const auditOrderItemsChangedDetails = auditSafeDetails.extend({
  ...orderEntryFields,
  ...orderLineEditFields,
});

export const auditRelatedRecords = z.strictObject({
  orderIds: z.array(relatedId), transactionIds: z.array(relatedId), shiftIds: z.array(relatedId),
});

export const auditOutput = z.strictObject({
  id: auditId,
  createdAt: z.iso.datetime(),
  actor: z.strictObject({ id: z.int(), fullName: z.string() }).nullable(),
  action: z.enum(AuditAction),
  entityType: z.string().nullable(),
  entityId: auditEntityId.nullable(),
});
const detailState = auditState.extend({
  ...programFields,
  ...artistFields,
  ...serviceAreaFields,
  ...diningTableFields,
  name: z.string().max(150).optional(),
  kind: z.enum(['SPECIAL', 'RECURRING', 'SOLO', 'BAND', ...AREA_KINDS]).optional(),
});
export const auditDetailOutput = auditOutput.extend({
  details: auditSafeDetails.extend({
    ...roomExtensionFields, ...roomMoveFields, ...cashierFields, ...failureFields, ...checkInFields,
    ...shiftCashMovementFields,
    ...tableReleasedFields,
    ...orderEntryFields,
    ...orderLineEditFields,
    before: detailState.optional(), after: detailState.optional(),
  }).nullable(),
  related: auditRelatedRecords,
});

export type AuditFilters = z.output<z.ZodObject<typeof auditFilters>>;
export type AuditList = z.output<typeof auditListQuery>;
export type AuditRelatedRecords = z.output<typeof auditRelatedRecords>;
