import type { Transaction } from "../../database/transaction.ts";
import type { OrderStatus } from "../../generated/prisma/enums.ts";
import { lockOrderRows } from "../orders/orders.public.ts";
import { lockRoomRentalRows } from "../rentals/rentals.public.ts";
import {
  lockOpenShiftIfOpen,
  requireOpenShift,
  type ShiftRecord,
} from "../shifts/shifts.public.ts";
import {
  lockPaymentTransactionRow,
  type LockedPaymentTransaction,
} from "./payments.repository.ts";

export type PaymentLockRequest = {
  /** Acquire the shared open-shift lock first (`409 SHIFT_NOT_OPEN` if none is open). */
  requireShift: boolean;
  /** Acquire the shared open-shift lock when a shift is open, returning `null` if closed. */
  lockOpenShift?: boolean;
  /** Payment transaction row to lock `FOR UPDATE` after the shift lock. */
  transactionId?: number;
  /** Room rental rows to lock `FOR UPDATE` in one ascending batch after any transaction lock. */
  roomRentalIds?: readonly number[];
  /** Order rows to lock `FOR UPDATE` in one ascending batch after any rental lock. */
  orderIds?: readonly number[];
};

export type PaymentLockResult = {
  shift: ShiftRecord | null;
  transaction: LockedPaymentTransaction | null;
  orders: { id: number; status: OrderStatus }[];
};

function acquireShiftLock(
  tx: Transaction,
  request: PaymentLockRequest,
): Promise<ShiftRecord | null> {
  if (request.requireShift) return requireOpenShift(tx);
  if (request.lockOpenShift) return lockOpenShiftIfOpen(tx);
  return Promise.resolve(null);
}

/**
 * Deadlock-free lock ordering shared by cash collection, QR confirmation, and
 * bank reconciliation. It matches the rental-before-order order of order entry
 * and checkout:
 *   1. Open cashier shift (shared lock via `requireOpenShift` or `lockOpenShiftIfOpen`)
 *   2. Payment transaction row (`FOR UPDATE`, when applicable)
 *   3. Room rental rows (one ordered batch `FOR UPDATE` sorted ascending by ID)
 *   4. Order rows (one ordered batch `FOR UPDATE` sorted ascending by ID)
 */
export async function acquirePaymentLocks(
  tx: Transaction,
  request: PaymentLockRequest,
): Promise<PaymentLockResult> {
  const shift = await acquireShiftLock(tx, request);
  const transaction =
    request.transactionId === undefined
      ? null
      : await lockPaymentTransactionRow(tx, request.transactionId);
  await lockRoomRentalRows(tx, request.roomRentalIds ?? []);
  const sortedOrderIds = [...new Set(request.orderIds ?? [])].toSorted(
    (left, right) => left - right,
  );
  const orders = await lockOrderRows(tx, sortedOrderIds);
  return { shift, transaction, orders };
}
