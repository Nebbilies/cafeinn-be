import type { ShiftDto } from "./shifts.schema.ts";
import type { ShiftRecord } from "./shifts.repository.ts";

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
