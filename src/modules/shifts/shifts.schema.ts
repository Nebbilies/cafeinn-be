import { z } from "zod";
import { MAX_SIGNED_INT } from "../../common/constants/database-limits.constants.ts";
import { SHIFT_CASH_MOVEMENT_KINDS } from "./constants/shifts.constants.ts";

/**
 * Opening cash adjustment: a non-negative whole amount inside signed 32-bit
 * bounds. Omitting it defaults to zero, so an empty body is a valid open.
 */
export const openShiftSchema = z.strictObject({
  openingCashAdjustment: z.int().min(0).max(MAX_SIGNED_INT).default(0),
});

export const shiftCashMovementKind = z.enum(SHIFT_CASH_MOVEMENT_KINDS);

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

export type OpenShiftInput = z.infer<typeof openShiftSchema>;
export type ShiftDto = z.infer<typeof shiftOutput>;
