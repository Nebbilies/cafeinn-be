import type { Transaction } from "../../database/transaction.ts";
import { ApiError } from "../../common/api-error.ts";
import {
  findOpenShift as findOpenShiftRow,
  findShiftById,
  lockOpenShiftShared,
  type ShiftRecord,
} from "./shifts.repository.ts";

export type { ShiftRecord };

/**
 * Read the current open cashier shift inside the caller's transaction.
 * Orders, collections, and refunds call this before attaching money to a
 * shift. Reads never create or close a shift.
 */
export function findOpenShift(tx: Transaction) {
  return findOpenShiftRow(tx);
}

/**
 * Acquire a shared row lock on the open cashier shift inside the caller's
 * transaction, returning `null` when no shift is open. Concurrent writes stay
 * parallel while a shift close waits for in-flight writes before freezing
 * expected cash.
 */
export async function lockOpenShiftIfOpen(
  tx: Transaction,
): Promise<ShiftRecord | null> {
  const shiftId = await lockOpenShiftShared(tx);
  if (shiftId === null) return null;
  const shift = await findShiftById(tx, shiftId);
  if (shift?.closedAt !== null) return null;
  return shift;
}

/**
 * Require an open cashier shift inside the caller's transaction, throwing
 * `409 SHIFT_NOT_OPEN` when none is open. Acquires a shared row lock on the
 * open shift so concurrent writes stay parallel while a shift close waits for
 * in-flight writes before freezing expected cash. The seam deliberately exposes
 * no close operation: other modules must never end another cashier's custody.
 */
export async function requireOpenShift(tx: Transaction): Promise<ShiftRecord> {
  const shift = await lockOpenShiftIfOpen(tx);
  if (shift === null) throw new ApiError(409, "SHIFT_NOT_OPEN");
  return shift;
}
