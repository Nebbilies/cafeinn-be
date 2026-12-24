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
import {
  lockPaymentAllocationRows,
  lockPaymentTransactionRows,
} from "./payments.refund-ledger.repository.ts";

export type PaymentLockRequest = {
  /** Acquire the shared open-shift lock first (`409 SHIFT_NOT_OPEN` if none is open). */
  requireShift: boolean;
  /** Acquire the shared open-shift lock when a shift is open, returning `null` if closed. */
  lockOpenShift?: boolean;
  /** Payment transaction row to lock `FOR UPDATE` after the shift lock. */
  transactionId?: number;
  /** Payment transaction rows to lock `FOR UPDATE` in one ascending batch after the shift lock. */
  transactionIds?: readonly number[];
  /** Room rental rows to lock `FOR UPDATE` in one ascending batch after any transaction lock. */
  roomRentalIds?: readonly number[];
  /** Order rows to lock `FOR UPDATE` in one ascending batch after any rental lock. */
  orderIds?: readonly number[];
  /** Payment allocation rows to lock `FOR UPDATE` in one ascending batch after any order lock. */
  allocationIds?: readonly number[];
};

export type PaymentLockResult = {
  shift: ShiftRecord | null;
  transaction: LockedPaymentTransaction | null;
  orders: { id: number; status: OrderStatus }[];
};

function normalizeIds(ids?: readonly number[]): number[] {
  return [...new Set(ids ?? [])].toSorted((left, right) => left - right);
}

function acquireShiftLock(
  tx: Transaction,
  request: PaymentLockRequest,
): Promise<ShiftRecord | null> {
  if (request.requireShift) return requireOpenShift(tx);
  if (request.lockOpenShift) return lockOpenShiftIfOpen(tx);
  return Promise.resolve(null);
}

async function acquireTransactionLocks(
  tx: Transaction,
  request: PaymentLockRequest,
): Promise<LockedPaymentTransaction | null> {
  const batchIds = normalizeIds(request.transactionIds);
  if (batchIds.length === 0) {
    return request.transactionId === undefined
      ? null
      : lockPaymentTransactionRow(tx, request.transactionId);
  }
  const allIds =
    request.transactionId === undefined
      ? batchIds
      : normalizeIds([...batchIds, request.transactionId]);
  const locked = await lockPaymentTransactionRows(tx, allIds);
  if (request.transactionId === undefined) return null;
  return locked.get(request.transactionId) ?? null;
}

/**
 * Deadlock-free lock ordering shared by cash collection, QR confirmation,
 * bank reconciliation, and refund ledger operations. It matches the
 * rental-before-order order of order entry and checkout:
 *   1. Open cashier shift (shared lock via `requireOpenShift` or `lockOpenShiftIfOpen`)
 *   2. Payment transaction row(s) (`FOR UPDATE`, ascending batch when multiple)
 *   3. Room rental rows (one ordered batch `FOR UPDATE` sorted ascending by ID)
 *   4. Order rows (one ordered batch `FOR UPDATE` sorted ascending by ID)
 *   5. Payment allocation rows (one ordered batch `FOR UPDATE` sorted ascending by ID)
 */
export async function acquirePaymentLocks(
  tx: Transaction,
  request: PaymentLockRequest,
): Promise<PaymentLockResult> {
  const shift = await acquireShiftLock(tx, request);
  const transaction = await acquireTransactionLocks(tx, request);
  await lockRoomRentalRows(tx, request.roomRentalIds ?? []);
  const orders = await lockOrderRows(tx, normalizeIds(request.orderIds));
  const sortedAllocationIds = normalizeIds(request.allocationIds);
  if (sortedAllocationIds.length > 0) {
    await lockPaymentAllocationRows(tx, sortedAllocationIds);
  }
  return { shift, transaction, orders };
}
