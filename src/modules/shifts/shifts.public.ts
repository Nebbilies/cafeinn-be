import type { Transaction } from "../../database/transaction.ts";
import { ApiError } from "../../common/api-error.ts";
import {
  findOpenShift as findOpenShiftRow,
  type ShiftRecord,
} from "./shifts.repository.ts";

/**
 * Read the current open cashier shift inside the caller's transaction.
 * Orders, collections, and refunds call this before attaching money to a
 * shift. Reads never create or close a shift.
 */
export function findOpenShift(tx: Transaction) {
  return findOpenShiftRow(tx);
}

/**
 * Require an open cashier shift inside the caller's transaction, throwing
 * `409 SHIFT_NOT_OPEN` when none is open. The seam deliberately exposes no
 * close operation: other modules must never end another cashier's custody.
 */
export async function requireOpenShift(tx: Transaction): Promise<ShiftRecord> {
  const shift = await findOpenShift(tx);
  if (!shift) throw new ApiError(409, "SHIFT_NOT_OPEN");
  return shift;
}
