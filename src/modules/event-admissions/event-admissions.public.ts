import type { Transaction } from "../../database/transaction.ts";
import {
  findEventSurchargeRow,
  lockEventSurchargeRow,
  updateEventSurchargeAmount,
  type LockedEventSurcharge,
} from "./event-admissions.repository.ts";

export type { LockedEventSurcharge } from "./event-admissions.repository.ts";

/**
 * Read one event surcharge's billing fields without locking. Callers use it to
 * resolve the order that owns the charge before taking any row lock.
 */
export function findEventSurcharge(
  tx: Transaction,
  surchargeId: number,
): Promise<LockedEventSurcharge | null> {
  return findEventSurchargeRow(tx, surchargeId);
}

/**
 * Lock one event surcharge row so its billed amount stays stable while a
 * caller decides a money adjustment on it. Returns `null` when the surcharge
 * does not exist; attendance and check-in rows are never touched.
 */
export function lockEventSurcharge(
  tx: Transaction,
  surchargeId: number,
): Promise<LockedEventSurcharge | null> {
  return lockEventSurchargeRow(tx, surchargeId);
}

/**
 * Persist the adjusted billed amount of one surcharge the caller already
 * locked. Admission, attendance, and check-in records remain unchanged.
 */
export function setEventSurchargeAmount(
  tx: Transaction,
  surchargeId: number,
  amount: number,
): Promise<{ id: number; amount: number }> {
  return updateEventSurchargeAmount(tx, surchargeId, amount);
}
