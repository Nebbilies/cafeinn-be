import type { Transaction } from "../../database/transaction.ts";
import type { OrderStatus } from "../../generated/prisma/enums.ts";
import { lockOrderRows } from "../orders/orders.public.ts";
import { requireOpenShift, type ShiftRecord } from "../shifts/shifts.public.ts";
import {
  lockPaymentTransactionRow,
  type LockedPaymentTransaction,
} from "./payments.repository.ts";

export type PaymentLockRequest = {
  /** Acquire the shared open-shift lock first (`409 SHIFT_NOT_OPEN` if none is open). */
  requireShift: boolean;
  /** Payment transaction row to lock `FOR UPDATE` after the shift lock. */
  transactionId?: number;
  /** Order rows to lock `FOR UPDATE` in one ascending batch after any transaction lock. */
  orderIds?: readonly number[];
};

export type PaymentLockResult = {
  shift: ShiftRecord | null;
  transaction: LockedPaymentTransaction | null;
  orders: { id: number; status: OrderStatus }[];
};

/**
 * Deadlock-free lock ordering shared by cash collection, QR confirmation, and
 * bank reconciliation:
 *   1. Open cashier shift (shared lock via `requireOpenShift`)
 *   2. Payment transaction row (`FOR UPDATE`, when applicable)
 *   3. Order rows (one ordered batch `FOR UPDATE` sorted ascending by ID)
 */
export async function acquirePaymentLocks(
  tx: Transaction,
  request: PaymentLockRequest,
): Promise<PaymentLockResult> {
  const shift = request.requireShift ? await requireOpenShift(tx) : null;
  const transaction =
    request.transactionId === undefined
      ? null
      : await lockPaymentTransactionRow(tx, request.transactionId);
  const sortedOrderIds = [...new Set(request.orderIds ?? [])].toSorted(
    (left, right) => left - right,
  );
  const orders = await lockOrderRows(tx, sortedOrderIds);
  return { shift, transaction, orders };
}
