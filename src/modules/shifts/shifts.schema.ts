import { z } from "zod";
import {
  MAX_SIGNED_INT,
  MAX_UNSIGNED_INT,
} from "../../common/constants/database-limits.constants.ts";
import {
  MAX_SHIFT_REASON_LENGTH,
  SHIFT_CASH_MOVEMENT_KINDS,
} from "./constants/shifts.constants.ts";

/**
 * Opening cash adjustment: a non-negative whole amount inside signed 32-bit
 * bounds. Omitting it defaults to zero, so an empty body is a valid open.
 */
export const openShiftSchema = z.strictObject({
  openingCashAdjustment: z.int().min(0).max(MAX_SIGNED_INT).default(0),
});

export const shiftCashMovementKind = z.enum(SHIFT_CASH_MOVEMENT_KINDS);

/**
 * Non-sales drawer movement (`thu chi hợp lệ`): a positive whole amount inside
 * unsigned 32-bit bounds and a mandatory trimmed reason.
 */
export const shiftCashMovementInput = z.strictObject({
  kind: shiftCashMovementKind,
  amount: z.int().min(1).max(MAX_UNSIGNED_INT),
  reason: z.string().trim().min(1).max(MAX_SHIFT_REASON_LENGTH),
});

export const shiftOutput = z.strictObject({
  id: z.int(),
  employeeId: z.int(),
  previousShiftId: z.int().nullable(),
  openedAt: z.iso.datetime(),
  closedAt: z.iso.datetime().nullable(),
  openingCashAdjustment: z.int(),
  openingBalance: z.int().nonnegative(),
  countedCash: z.int().nonnegative().nullable(),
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

export const shiftCashBreakdown = z.strictObject({
  cashCollections: cashTotals,
  cashRefunds: cashTotals,
  bankTransferCollections: cashTotals,
  bankTransferRefunds: cashTotals,
  cashIn: cashTotals,
  cashOut: cashTotals,
  movements: z.array(shiftCashMovementOutput),
});

const pendingOrder = z.strictObject({
  id: z.int(),
  serviceType: z.enum(["DINE_IN", "STUDY_ROOM", "TAKEAWAY"]),
  status: z.literal("OPEN"),
  totalAmount: z.int().nonnegative(),
  collectedAmount: z.int().nonnegative(),
  remainingAmount: z.int().nonnegative(),
  createdAt: z.iso.datetime(),
});

const pendingRoomRental = z.strictObject({
  id: z.int(),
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
  allocationId: z.int(),
  status: z.enum(["PENDING_APPROVAL", "APPROVED", "FAILED"]),
  amount: z.int().nonnegative(),
  reason: z.string(),
  createdAt: z.iso.datetime(),
});

const pendingReconciliationTransaction = z.strictObject({
  id: z.int(),
  receivedInShiftId: z.int(),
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
});

export const currentShiftOutput = z.strictObject({
  shift: shiftOutput,
  expectedCash: z.int(),
  cash: shiftCashBreakdown,
  pendingHandover,
});

export const closedShiftSummary = z.strictObject({
  id: z.int(),
  employeeId: z.int(),
  previousShiftId: z.int().nullable(),
  openedAt: z.iso.datetime(),
  closedAt: z.iso.datetime().nullable(),
  openingCashAdjustment: z.int(),
  countedCash: z.int().nonnegative().nullable(),
});

export const handoverPreviewOutput = z.strictObject({
  shiftOpen: z.boolean(),
  currentShift: shiftOutput.nullable(),
  previousClosedShift: closedShiftSummary.nullable(),
  previousCountedCash: z.int().nonnegative(),
  preservedHandover: pendingHandover.nullable(),
  pendingHandover,
});

export type OpenShiftInput = z.infer<typeof openShiftSchema>;
export type ShiftCashMovementInput = z.infer<typeof shiftCashMovementInput>;
export type ShiftCashMovementDto = z.infer<typeof shiftCashMovementOutput>;
export type ShiftDto = z.infer<typeof shiftOutput>;
export type ShiftCashBreakdownDto = z.infer<typeof shiftCashBreakdown>;
export type PendingHandoverDto = z.infer<typeof pendingHandover>;
export type CurrentShiftDto = z.infer<typeof currentShiftOutput>;
export type ClosedShiftSummaryDto = z.infer<typeof closedShiftSummary>;
export type HandoverPreviewDto = z.infer<typeof handoverPreviewOutput>;
