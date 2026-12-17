import type {
  ClosedShiftSummaryDto,
  CurrentShiftDto,
  PendingHandoverDto,
  ShiftCashMovementDto,
  ShiftCloseDto,
  ShiftClosedDetailsDto,
  ShiftDto,
} from "./shifts.schema.ts";
import type { ShiftCash } from "./shifts.expected-cash.ts";
import type {
  ShiftCashMovementRecord,
  ShiftRecord,
} from "./shifts.repository.ts";

/**
 * Cashier shift response. `openingBalance` is derived at read time from the
 * predecessor's counted cash plus this shift's stored adjustment, so the
 * handover figure is always the same arithmetic the close recorded.
 */
export function shiftDto(row: ShiftRecord, openingBalance: number): ShiftDto {
  return {
    id: row.id,
    employeeId: row.employeeId,
    previousShiftId: row.previousShiftId,
    openedAt: row.openedAt.toISOString(),
    closedAt: row.closedAt?.toISOString() ?? null,
    openingCashAdjustment: row.openingCashAdjustment,
    openingBalance,
    countedCash: row.countedCash,
  };
}

export function drawerMovementDto(
  row: ShiftCashMovementRecord,
): ShiftCashMovementDto {
  return {
    id: row.id,
    shiftId: row.shiftId,
    kind: row.kind,
    amount: row.amount,
    reason: row.reason,
    employeeId: row.employeeId,
    createdAt: row.createdAt.toISOString(),
  };
}

/** Current open shift with live expected cash and the pending handover list. */
export function currentShiftDto(
  shift: ShiftRecord,
  cash: ShiftCash,
  pendingHandover: PendingHandoverDto,
): CurrentShiftDto {
  return {
    shift: shiftDto(shift, cash.openingBalance),
    expectedCash: cash.expectedCash,
    cash: {
      cashCollections: cash.cashCollections,
      cashRefunds: cash.cashRefunds,
      bankTransferCollections: cash.bankTransferCollections,
      bankTransferRefunds: cash.bankTransferRefunds,
      cashIn: cash.cashIn,
      cashOut: cash.cashOut,
      movements: cash.movements.map(drawerMovementDto),
    },
    pendingHandover,
  };
}

export function closedShiftSummaryDto(row: ShiftRecord): ClosedShiftSummaryDto {
  return {
    id: row.id,
    employeeId: row.employeeId,
    previousShiftId: row.previousShiftId,
    openedAt: row.openedAt.toISOString(),
    closedAt: row.closedAt?.toISOString() ?? null,
    openingCashAdjustment: row.openingCashAdjustment,
    countedCash: row.countedCash,
  };
}

/**
 * Close result. The reconciliation and handover come from the persisted
 * `SHIFT_CLOSED` snapshot, while the custody fields come from the shift row, so
 * a replayed close returns exactly what the first close stored.
 */
export function shiftCloseDto(
  row: ShiftRecord,
  details: ShiftClosedDetailsDto,
): ShiftCloseDto {
  return {
    shift: shiftDto(row, details.openingBalance),
    expectedCash: details.expectedCash,
    countedCash: row.countedCash ?? details.countedCash,
    difference: details.difference,
    explanation: row.explanation ?? null,
    handover: details.handover,
  };
}
