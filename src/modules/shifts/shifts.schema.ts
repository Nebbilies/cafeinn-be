import { z } from "zod";
import {
  MAX_SIGNED_INT,
  MAX_UNSIGNED_INT,
} from "../../common/constants/database-limits.constants.ts";
import { paginatedResponse, paginationQuery } from "../../common/pagination.ts";
import { instant } from "../../common/schemas/instant.schema.ts";
import { positiveIntId } from "../../common/schemas/positive-int-id.schema.ts";
import {
  DEFAULT_SHIFT_HISTORY_SORT,
  DEFAULT_SHIFT_HISTORY_SORT_ORDER,
  MAX_SHIFT_EXPLANATION_LENGTH,
  MAX_SHIFT_REASON_LENGTH,
  PENDING_HANDOVER_REFUND_STATUSES,
  SHIFT_CASH_MOVEMENT_KINDS,
  SHIFT_HISTORY_SORT_FIELDS,
  SHIFT_HISTORY_SORT_ORDERS,
  SHIFT_HISTORY_STATUSES,
} from "./constants/shifts.constants.ts";

const shiftPreviewRevision = z.string().regex(/^[a-f0-9]{64}$/);

/**
 * Opening cash adjustment: a non-negative whole amount inside signed 32-bit
 * bounds. Omitting the adjustment defaults to zero.
 */
export const openShiftSchema = z.strictObject({
  revision: shiftPreviewRevision,
  openingCashAdjustment: z.int().min(0).max(MAX_SIGNED_INT).default(0),
});

export const shiftCashMovementKind = z.enum(SHIFT_CASH_MOVEMENT_KINDS);

/**
 * Non-sales drawer movement (`thu chi hợp lệ`): a positive whole amount inside
 * unsigned 32-bit bounds and a mandatory trimmed reason.
 */
export const shiftCashMovementInput = z.strictObject({
  shiftId: z.int().min(1).max(MAX_SIGNED_INT),
  requestId: z.uuid().transform((value) => value.toLowerCase()),
  kind: shiftCashMovementKind,
  amount: z.int().min(1).max(MAX_UNSIGNED_INT),
  reason: z.string().trim().min(1).max(MAX_SHIFT_REASON_LENGTH),
});

/**
 * Close payload: the physical cash counted at the till plus an optional
 * explanation for a non-zero difference. The amount is a whole number inside
 * unsigned 32-bit bounds because `countedCash` is INT UNSIGNED; a non-zero
 * difference requires the explanation at the service seam.
 */
export const closeShiftSchema = z.strictObject({
  revision: shiftPreviewRevision,
  countedCash: z.int().min(0).max(MAX_UNSIGNED_INT),
  explanation: z.string().trim().max(MAX_SHIFT_EXPLANATION_LENGTH).optional(),
});

export const shiftId = positiveIntId.transform(Number);

export const shiftHistoryStatus = z.enum(SHIFT_HISTORY_STATUSES);

const employeeSummary = z.strictObject({ id: z.int(), fullName: z.string() });

/**
 * Allowlisted history filters. `from` is inclusive and `to` is exclusive on the
 * shift's open instant, following the audit list range convention. `status` is
 * derived from the close instant, so it maps to a null or non-null `closedAt`
 * predicate instead of a stored column.
 */
export const shiftHistoryFilters = {
  from: instant.optional(),
  to: instant.optional(),
  employeeId: positiveIntId.optional(),
  status: shiftHistoryStatus.optional(),
  sortBy: z.enum(SHIFT_HISTORY_SORT_FIELDS).default(DEFAULT_SHIFT_HISTORY_SORT),
  sortOrder: z.enum(SHIFT_HISTORY_SORT_ORDERS).default(
    DEFAULT_SHIFT_HISTORY_SORT_ORDER,
  ),
};

export function orderedShiftInstants({ from, to }: { from?: string; to?: string }) {
  return from === undefined || to === undefined || Date.parse(from) < Date.parse(to);
}

export const listShiftsQuery = paginationQuery
  .safeExtend(shiftHistoryFilters)
  .strict()
  .refine(orderedShiftInstants, { path: ["to"], message: "End must be after start." });

const shiftCustodyFields = {
  id: z.int(),
  employeeId: z.int(),
  previousShiftId: z.int().nullable(),
  openedAt: z.iso.datetime(),
  closedAt: z.iso.datetime().nullable(),
  openingCashAdjustment: z.int(),
  countedCash: z.int().nonnegative().nullable(),
};

export const shiftOutput = z.strictObject({
  ...shiftCustodyFields,
  openingBalance: z.int().nonnegative(),
});

export const shiftCashMovementOutput = z.strictObject({
  id: z.int(),
  shiftId: z.int(),
  kind: shiftCashMovementKind,
  amount: z.int().nonnegative(),
  reason: z.string(),
  employeeId: z.int(),
  createdAt: z.iso.datetime(),
});

const cashTotals = z.strictObject({
  count: z.int().nonnegative(),
  total: z.int().nonnegative(),
});

const shiftCashTotalFields = {
  cashCollections: cashTotals,
  cashRefunds: cashTotals,
  bankTransferCollections: cashTotals,
  bankTransferRefunds: cashTotals,
  cashIn: cashTotals,
  cashOut: cashTotals,
};

export const recordedCashBreakdown = z.object({
  ...shiftCashTotalFields,
  cashReconciliationRequired: cashTotals,
}).partial();

export const shiftCashBreakdown = z.strictObject({
  ...shiftCashTotalFields,
  cashReconciliationRequired: cashTotals,
  movements: z.array(shiftCashMovementOutput),
});

const pendingOrder = z.strictObject({
  id: z.int(),
  sourceShiftId: z.int().nullable().optional(),
  serviceType: z.enum(["DINE_IN", "STUDY_ROOM", "TAKEAWAY"]),
  status: z.enum(["OPEN", "PAID"]),
  remainingPrepUnits: z.int().nonnegative().nullable().default(null),
  totalAmount: z.int().nonnegative(),
  collectedAmount: z.int().nonnegative(),
  remainingAmount: z.int().nonnegative(),
  createdAt: z.iso.datetime(),
});

const pendingRoomRental = z.strictObject({
  id: z.int(),
  sourceShiftId: z.int().nullable().optional(),
  roomId: z.int(),
  roomBookingId: z.int().nullable(),
  contactName: z.string().nullable(),
  checkedInAt: z.iso.datetime(),
  expectedCheckoutAt: z.iso.datetime(),
  totalAmount: z.int().nonnegative().nullable(),
  collectedAmount: z.int().nonnegative(),
  remainingAmount: z.int().nonnegative().nullable(),
});

const pendingRefundRequest = z.strictObject({
  id: z.int(),
  sourceShiftId: z.int().nullable().optional(),
  allocationId: z.int(),
  status: z.enum(PENDING_HANDOVER_REFUND_STATUSES),
  amount: z.int().nonnegative(),
  reason: z.string(),
  createdAt: z.iso.datetime(),
});

const pendingReconciliationTransaction = z.strictObject({
  id: z.int(),
  sourceShiftId: z.int().nullable().optional(),
  receivedInShiftId: z.int().nullable(),
  kind: z.enum(["COLLECTION", "REFUND"]),
  method: z.enum(["CASH", "BANK_TRANSFER"]),
  amount: z.int().nonnegative(),
  status: z.literal("RECONCILIATION_REQUIRED"),
  createdAt: z.iso.datetime(),
});

/**
 * Unresolved work captured by a close and shown to the next cashier. The exact
 * same shape is persisted inside `SHIFT_CLOSED.details.handover`.
 */
export const pendingHandover = z.strictObject({
  orders: z.array(pendingOrder),
  roomRentals: z.array(pendingRoomRental),
  refundRequests: z.array(pendingRefundRequest),
  reconciliationTransactions: z.array(pendingReconciliationTransaction),
  pendingQrTransactions: z.array(pendingReconciliationTransaction.extend({
    status: z.literal("PENDING"),
    kind: z.enum(["COLLECTION", "REFUND"]),
    method: z.literal("BANK_TRANSFER"),
  })).default([]),
});

export const acceptedHandover = z.strictObject({
  sourceShiftId: z.int().nullable(),
  receivingShiftId: z.int(),
  work: pendingHandover,
});

/**
 * One shift-history row: the custody fields of a shift plus the responsible
 * employee and the derived open/closed state. Reconciliation arithmetic stays in
 * the detail response.
 */
export const shiftHistoryRow = shiftOutput.extend({
  employee: employeeSummary,
  status: shiftHistoryStatus,
});

export const shiftHistoryOutput = paginatedResponse(shiftHistoryRow);

/**
 * Full reconciliation for one shift. Live totals and drawer movements come from
 * the persisted ledger; a closed shift reports the expected cash and the
 * handover preserved by its `SHIFT_CLOSED` audit row.
 */
export const shiftDetailOutput = z.strictObject({
  shift: shiftOutput,
  employee: employeeSummary,
  closedByEmployeeId: z.int().nullable(),
  closedByEmployee: employeeSummary.nullable(),
  expectedCash: z.int(),
  countedCash: z.int().nonnegative().nullable(),
  difference: z.int().nullable(),
  explanation: z.string().nullable(),
  cash: shiftCashBreakdown.extend({ cashReconciliationRequired: cashTotals.nullable() }),
  handover: pendingHandover.nullable(),
});

export const currentShiftOutput = z.strictObject({
  revision: shiftPreviewRevision,
  shift: shiftOutput,
  expectedCash: z.int(),
  cash: shiftCashBreakdown,
  pendingHandover,
});

export const closedShiftSummary = z.strictObject(shiftCustodyFields);

export const handoverPreviewOutput = z.strictObject({
  revision: shiftPreviewRevision.nullable(),
  shiftOpen: z.boolean(),
  currentShift: shiftOutput.nullable(),
  previousClosedShift: closedShiftSummary.nullable(),
  previousCountedCash: z.int().nonnegative(),
  previousReconciliation: shiftDetailOutput.nullable(),
  acceptedHandover: acceptedHandover.nullable(),
  preservedHandover: pendingHandover.nullable(),
  pendingHandover,
});

/**
 * The close snapshot stored in `SHIFT_CLOSED.details` and returned by the close
 * endpoint. It carries the reconciliation arithmetic, every cash, bank-transfer,
 * and drawer-movement total, the shift owner and the closing actor, and the
 * handover captured at close time. Reading it back is what makes a repeated
 * close idempotent.
 */
export const shiftClosedDetails = z.strictObject({
  expectedCash: z.int(),
  countedCash: z.int().nonnegative(),
  difference: z.int(),
  openingBalance: z.int(),
  openingCashAdjustment: z.int(),
  ...shiftCashTotalFields,
  cashReconciliationRequired: cashTotals.optional(),
  ownerEmployeeId: z.int(),
  closedByEmployeeId: z.int(),
  explanation: z.string().nullable(),
  handover: pendingHandover,
});

export const shiftCloseOutput = z.strictObject({
  shift: shiftOutput,
  expectedCash: z.int(),
  countedCash: z.int().nonnegative(),
  difference: z.int(),
  explanation: z.string().nullable(),
  handover: pendingHandover,
});

export type OpenShiftInput = z.infer<typeof openShiftSchema>;
export type CloseShiftInput = z.infer<typeof closeShiftSchema>;
export type ShiftCashMovementInput = z.infer<typeof shiftCashMovementInput>;
export type ShiftCashMovementDto = z.infer<typeof shiftCashMovementOutput>;
export type ShiftDto = z.infer<typeof shiftOutput>;
export type ShiftCashBreakdownDto = z.infer<typeof shiftCashBreakdown>;
export type PendingHandoverDto = z.infer<typeof pendingHandover>;
export type CurrentShiftDto = z.infer<typeof currentShiftOutput>;
export type ClosedShiftSummaryDto = z.infer<typeof closedShiftSummary>;
export type HandoverPreviewDto = z.infer<typeof handoverPreviewOutput>;
export type ShiftClosedDetailsDto = z.infer<typeof shiftClosedDetails>;
export type ShiftCloseDto = z.infer<typeof shiftCloseOutput>;
export type ShiftHistoryQuery = z.output<typeof listShiftsQuery>;
export type ShiftHistoryRowDto = z.infer<typeof shiftHistoryRow>;
export type ShiftDetailDto = z.infer<typeof shiftDetailOutput>;
