import type {
  ClosedShiftSummaryDto,
  CurrentShiftDto,
  PendingHandoverDto,
  ShiftCashBreakdownDto,
  ShiftCashMovementDto,
  ShiftCloseDto,
  ShiftClosedDetailsDto,
  ShiftDetailDto,
  ShiftDto,
  ShiftHistoryRowDto,
} from "./shifts.schema.ts";
import type { ShiftCash } from "./shifts.expected-cash.ts";
import type {
  ShiftCashMovementRecord,
  ShiftRecord,
  ShiftReportRecord,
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

/** Cash, bank-transfer, and drawer-movement totals with their movement rows. */
export function shiftCashBreakdownDto(cash: ShiftCash): ShiftCashBreakdownDto {
  return {
    cashCollections: cash.cashCollections,
    cashRefunds: cash.cashRefunds,
    bankTransferCollections: cash.bankTransferCollections,
    bankTransferRefunds: cash.bankTransferRefunds,
    cashIn: cash.cashIn,
    cashOut: cash.cashOut,
    movements: cash.movements.map(drawerMovementDto),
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
    cash: shiftCashBreakdownDto(cash),
    pendingHandover,
  };
}

/**
 * One history row. The predecessor's counted cash arrives with the row, so the
 * opening balance is the same derivation the current-shift view uses.
 */
export function shiftHistoryRowDto(row: ShiftReportRecord): ShiftHistoryRowDto {
  return {
    ...shiftDto(
      row,
      (row.previousShift?.countedCash ?? 0) + row.openingCashAdjustment,
    ),
    employee: { id: row.employee.id, fullName: row.employee.fullName },
    status: row.closedAt === null ? "OPEN" : "CLOSED",
  };
}

/**
 * One shift's full reconciliation. Live ledger totals and drawer movements stay
 * as recorded; a closed shift reports the expected cash and the handover its
 * `SHIFT_CLOSED` snapshot preserved, while an open shift reports null close
 * fields and the running expected cash.
 */
export function shiftDetailDto(
  row: ShiftReportRecord,
  cash: ShiftCash,
  preserved: ShiftClosedDetailsDto | null,
  handover: PendingHandoverDto | null,
): ShiftDetailDto {
  const expectedCash = preserved?.expectedCash ?? cash.expectedCash;
  return {
    shift: shiftDto(row, cash.openingBalance),
    employee: { id: row.employee.id, fullName: row.employee.fullName },
    expectedCash,
    countedCash: row.countedCash,
    difference: row.countedCash === null ? null : row.countedCash - expectedCash,
    explanation: row.explanation,
    cash: shiftCashBreakdownDto(cash),
    handover,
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
