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
import { shiftRevision } from "./shifts.preview.ts";
import type { ShiftCash } from "./shifts.expected-cash.ts";
import type {
  ShiftCashMovementRecord,
  ShiftRecord,
  ShiftReportRecord,
} from "./shifts.repository.ts";

function shiftCustodyDto(row: ShiftRecord): ClosedShiftSummaryDto {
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
 * Cashier shift response. `openingBalance` is derived at read time from the
 * predecessor's counted cash plus this shift's stored adjustment, so the
 * handover figure is always the same arithmetic the close recorded.
 */
export function shiftDto(row: ShiftRecord, openingBalance: number): ShiftDto {
  return {
    ...shiftCustodyDto(row),
    openingBalance,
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
    cashReconciliationRequired: cash.cashReconciliationRequired,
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
    revision: shiftRevision("CLOSE", {
      shiftId: shift.id,
      expectedCash: cash.expectedCash,
      pendingHandover,
    }),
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

/** A closed shift uses recorded reconciliation fields and retains the legacy fallback. */
export function shiftDetailDto(
  row: ShiftReportRecord,
  cash: ShiftCash,
  evidence: Pick<ShiftDetailDto, "expectedCash" | "handover" | "closedByEmployee" | "closedByEmployeeId">
    & { cashReconciliationRequired: ShiftDetailDto["cash"]["cashReconciliationRequired"] },
): ShiftDetailDto {
  return {
    shift: shiftDto(row, cash.openingBalance),
    employee: { id: row.employee.id, fullName: row.employee.fullName },
    closedByEmployeeId: evidence.closedByEmployeeId,
    closedByEmployee: evidence.closedByEmployee,
    expectedCash: evidence.expectedCash,
    countedCash: row.countedCash,
    difference: row.countedCash === null ? null : row.countedCash - evidence.expectedCash,
    explanation: row.explanation,
    cash: { ...shiftCashBreakdownDto(cash), cashReconciliationRequired: evidence.cashReconciliationRequired },
    handover: evidence.handover,
  };
}

export function closedShiftSummaryDto(row: ShiftRecord): ClosedShiftSummaryDto {
  return shiftCustodyDto(row);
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
