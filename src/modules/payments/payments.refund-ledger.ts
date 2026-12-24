import { ApiError } from "../../common/api-error.ts";
import { isUniqueConflict } from "../../common/utils/prisma-errors.ts";
import type { Transaction } from "../../database/transaction.ts";
import type {
  OrderStatus,
  PaymentMethod,
  RefundStatus,
  TransactionKind,
  TransactionStatus,
} from "../../generated/prisma/enums.ts";
import type { ShiftRecord } from "../shifts/shifts.public.ts";
import {
  MAX_BANK_REFERENCE_LENGTH,
  REFUND_RESERVING_STATUSES,
} from "./payments.constants.ts";
import { acquirePaymentLocks } from "./payments.locks.ts";
import {
  createRefundTransactionAndLink,
  finalizeBankRefundTransactionRow,
  findAllocationLockMeta,
  findAllocationRefundTotals,
  findAllocationsRefundTotals,
  findOrderItemCollectionLockMeta,
  findRefundRequestAllocationId,
  findRefundTransactionById,
  lockRefundRequestRow,
  type AllocationRefundTotalsRow,
  type OrderItemCollectionLockMeta,
  type RefundTransactionRow,
} from "./payments.refund-ledger.repository.ts";
import { findTransactionIdByBankReference } from "./payments.repository.ts";

const RESERVING_STATUS_SET = new Set<RefundStatus>(REFUND_RESERVING_STATUSES);

export type PaymentAllocationSourceKind =
  | "ORDER_ITEMS"
  | "EVENT_SURCHARGE"
  | "ROOM_RENTAL";

export type RefundBalanceBreakdown = {
  allocationId: number;
  transactionId: number;
  transactionKind: TransactionKind;
  transactionStatus: TransactionStatus;
  paymentMethod: PaymentMethod;
  transactionAmount: number;
  originalOrderId: number | null;
  sourceKind: PaymentAllocationSourceKind;
  orderId: number | null;
  eventSurchargeId: number | null;
  roomRentalId: number | null;
  allocationAmount: number;
  completedRefundAmount: number;
  reservedRefundAmount: number;
  /** Remaining refundable amount; always `0` unless parent transaction is `SUCCEEDED` `COLLECTION`. */
  refundableAmount: number;
  /** True strictly when the parent transaction is a `SUCCEEDED` `COLLECTION`. */
  isRefundableCollection: boolean;
};

export type LockAllocationForRefundInput = {
  allocationId: number;
  /** Acquire the shared open-shift lock first (`409 SHIFT_NOT_OPEN` if none is open). */
  requireShift?: boolean;
  /** Acquire the shared open-shift lock when a shift is open. */
  lockOpenShift?: boolean;
  /** Lock parent room rental and order rows in the shared deadlock-free order. Defaults to `true`. */
  lockOwners?: boolean;
};

export type LockedAllocationForRefund = {
  shift: ShiftRecord | null;
  balance: RefundBalanceBreakdown;
};

export type CreateRefundTransactionInput = {
  refundRequestId: number;
  /** Optional expected open shift ID; defaults to the currently open shift locked inside `tx`. */
  receivedInShiftId?: number;
  transferContent?: string | null;
  requestKey?: string | null;
  requestFingerprint?: string | null;
};

export type CreateRefundTransactionResult = {
  transaction: RefundTransactionRow;
  /** `true` when this call inserted and linked a new transaction; `false` on replay. */
  created: boolean;
};

export type FinalizePendingBankRefundInput =
  | {
      transactionId: number;
      outcome: "SUCCEEDED";
      bankReference: string;
      reconciliationNote?: string | null;
      receivedInShiftId?: number | null;
    }
  | {
      transactionId: number;
      outcome: "RETURNED";
      bankReference?: string | null;
      reconciliationNote?: string | null;
    };

export type FinalizePendingBankRefundResult = {
  transaction: RefundTransactionRow;
  /** `true` when this call transitioned the transaction out of `PENDING`; `false` on replay. */
  finalized: boolean;
};

export function resolveSourceKind(row: {
  orderId: number | null;
  eventSurchargeId: number | null;
}): PaymentAllocationSourceKind {
  if (row.orderId !== null) return "ORDER_ITEMS";
  if (row.eventSurchargeId !== null) return "EVENT_SURCHARGE";
  return "ROOM_RENTAL";
}

function buildRefundBalance(
  row: AllocationRefundTotalsRow,
): RefundBalanceBreakdown {
  const isRefundableCollection =
    row.transaction.kind === "COLLECTION" &&
    row.transaction.status === "SUCCEEDED";
  let completedRefundAmount = 0;
  let reservedRefundAmount = 0;
  for (const total of row.refundTotals) {
    if (total.status === "COMPLETED") {
      completedRefundAmount += total.amount;
    } else if (RESERVING_STATUS_SET.has(total.status)) {
      reservedRefundAmount += total.amount;
    }
  }
  const refundableAmount = isRefundableCollection
    ? Math.max(0, row.amount - completedRefundAmount - reservedRefundAmount)
    : 0;
  return {
    allocationId: row.id,
    transactionId: row.transactionId,
    transactionKind: row.transaction.kind,
    transactionStatus: row.transaction.status,
    paymentMethod: row.transaction.method,
    transactionAmount: row.transaction.amount,
    originalOrderId: row.originalOrderId,
    sourceKind: resolveSourceKind(row),
    orderId: row.orderId,
    eventSurchargeId: row.eventSurchargeId,
    roomRentalId: row.roomRentalId,
    allocationAmount: row.amount,
    completedRefundAmount,
    reservedRefundAmount,
    refundableAmount,
    isRefundableCollection,
  };
}

function normalizeBankReference(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > MAX_BANK_REFERENCE_LENGTH) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      "Bank reference must be between 1 and 50 characters.",
    );
  }
  return trimmed;
}

async function assertBankReferenceAvailable(
  tx: Transaction,
  bankReference: string,
  transactionId: number,
): Promise<void> {
  const existing = await findTransactionIdByBankReference(tx, bankReference);
  if (existing !== null && existing.id !== transactionId) {
    throw new ApiError(
      409,
      "DUPLICATE_IDENTIFIER",
      "Bank reference is already recorded.",
    );
  }
}

/**
 * Compute one allocation's refundable balance without acquiring row locks.
 * Intended for read/detail views; mutations must call `lockAllocationForRefund`.
 */
export async function getAllocationRefundBalance(
  tx: Transaction,
  allocationId: number,
): Promise<RefundBalanceBreakdown | null> {
  const row = await findAllocationRefundTotals(tx, allocationId);
  return row === null ? null : buildRefundBalance(row);
}

/**
 * Batch-compute refundable balances for multiple allocations without acquiring
 * row locks. Intended for paginated list views; avoids per-row queries.
 */
export async function getAllocationRefundBalances(
  tx: Transaction,
  allocationIds: readonly number[],
): Promise<Map<number, RefundBalanceBreakdown>> {
  const rows = await findAllocationsRefundTotals(tx, allocationIds);
  return new Map(rows.map((row) => [row.id, buildRefundBalance(row)] as const));
}

export type LockedOrderItemRefundBalances =
  | { status: "order_not_found" }
  | { status: "changed" }
  | {
      status: "locked";
      order: { id: number; status: OrderStatus };
      /** Balances ordered oldest-first (`t.created_at ASC, t.id ASC, a.id ASC`). */
      balances: RefundBalanceBreakdown[];
    };

/**
 * Pre-read the `ORDER_ITEMS` collection transaction and allocation IDs for an
 * order so callers can acquire locks in the global deadlock-free order
 * (`transaction -> order -> allocation`).
 */
export function listOrderItemCollectionLockMeta(
  tx: Transaction,
  orderId: number,
): Promise<OrderItemCollectionLockMeta> {
  return findOrderItemCollectionLockMeta(tx, orderId);
}

/**
 * Acquire locks for an order and its candidate `ORDER_ITEMS` allocations in the
 * shared deadlock-free order (`transaction -> order -> allocation`), then
 * verify no new succeeded `ORDER_ITEMS` collection appeared concurrently.
 * Returns balances ordered oldest-first when the locked set is complete.
 */
export async function lockOrderItemRefundBalances(
  tx: Transaction,
  orderId: number,
  candidateMeta: OrderItemCollectionLockMeta,
): Promise<LockedOrderItemRefundBalances> {
  const locks = await acquirePaymentLocks(tx, {
    requireShift: false,
    transactionIds: candidateMeta.transactionIds,
    orderIds: [orderId],
    allocationIds: candidateMeta.allocationIds,
  });
  const order = locks.orders[0];
  if (order === undefined) return { status: "order_not_found" };
  const currentMeta = await findOrderItemCollectionLockMeta(tx, orderId);
  const lockedTxSet = new Set(candidateMeta.transactionIds);
  const lockedAllocationSet = new Set(candidateMeta.allocationIds);
  const hasNewTx = currentMeta.transactionIds.some((id) => !lockedTxSet.has(id));
  const hasNewAllocation = currentMeta.allocationIds.some(
    (id) => !lockedAllocationSet.has(id),
  );
  if (hasNewTx || hasNewAllocation) return { status: "changed" };
  const balanceMap = await getAllocationRefundBalances(
    tx,
    currentMeta.allocationIds,
  );
  const balances: RefundBalanceBreakdown[] = [];
  for (const allocationId of currentMeta.allocationIds) {
    const balance = balanceMap.get(allocationId);
    if (balance !== undefined) balances.push(balance);
  }
  return { status: "locked", order, balances };
}

/**
 * Lock one payment allocation together with its shift (optional), parent
 * payment transaction, and parent rental/order rows in the shared deadlock-free
 * order, then compute its authoritative refundable balance.
 */
export async function lockAllocationForRefund(
  tx: Transaction,
  input: LockAllocationForRefundInput,
): Promise<LockedAllocationForRefund | null> {
  const meta = await findAllocationLockMeta(tx, input.allocationId);
  if (meta === null) return null;
  const lockOwners = input.lockOwners ?? true;
  const locks = await acquirePaymentLocks(tx, {
    requireShift: input.requireShift ?? false,
    lockOpenShift: input.lockOpenShift,
    transactionId: meta.transactionId,
    roomRentalIds:
      lockOwners && meta.roomRentalId !== null ? [meta.roomRentalId] : [],
    orderIds:
      lockOwners && meta.originalOrderId !== null
        ? [meta.originalOrderId]
        : [],
    allocationIds: [meta.id],
  });
  const balance = await getAllocationRefundBalance(tx, meta.id);
  if (balance === null) return null;
  return { shift: locks.shift, balance };
}

function assertMatchingExecutionReplayKey(
  existing: RefundTransactionRow,
  input: CreateRefundTransactionInput,
): void {
  if (input.requestKey === undefined || input.requestKey === null) return;
  if (
    existing.requestKey !== input.requestKey ||
    existing.requestFingerprint !== (input.requestFingerprint ?? null)
  ) {
    throw new ApiError(
      409,
      "DUPLICATE_IDENTIFIER",
      "requestKey or payload conflicts with the already executed refund request.",
    );
  }
}

async function replayLinkedRefundTransaction(
  tx: Transaction,
  refundTransactionId: number,
  input: CreateRefundTransactionInput,
): Promise<CreateRefundTransactionResult> {
  const existing = await findRefundTransactionById(tx, refundTransactionId);
  if (existing?.kind !== "REFUND") {
    throw new ApiError(
      409,
      "PAYMENT_NOT_RECONCILABLE",
      "Refund request is linked to an invalid payment transaction.",
    );
  }
  assertMatchingExecutionReplayKey(existing, input);
  return { transaction: existing, created: false };
}

function assertRefundRequestExecutable(
  locked: LockedAllocationForRefund,
  request: { status: string; amount: number },
  input: CreateRefundTransactionInput,
): number {
  if (locked.shift === null) {
    throw new ApiError(409, "SHIFT_NOT_OPEN");
  }
  const openShiftId = locked.shift.id;
  if (
    input.receivedInShiftId !== undefined &&
    input.receivedInShiftId !== openShiftId
  ) {
    throw new ApiError(409, "SHIFT_NOT_OPEN");
  }
  if (request.status !== "APPROVED") {
    throw new ApiError(409, "REFUND_NOT_APPROVED");
  }
  if (request.amount <= 0) {
    throw new ApiError(400, "INVALID_INPUT", "Refund amount must be positive.");
  }
  const { balance } = locked;
  if (!balance.isRefundableCollection) {
    throw new ApiError(
      409,
      "TRANSACTION_NOT_CONFIRMED",
      "Refunds require a succeeded collection transaction.",
    );
  }
  if (
    balance.completedRefundAmount + balance.reservedRefundAmount >
    balance.allocationAmount
  ) {
    throw new ApiError(
      409,
      "REFUND_EXCEEDS_BALANCE",
      "Refund amount exceeds the allocation's refundable balance.",
    );
  }
  return openShiftId;
}

/**
 * Create at most one `REFUND` `PaymentTransaction` (`cashTendered = null`) linked
 * uniquely to a `RefundRequest`, always using the original collection's method:
 * - `CASH` creates a `SUCCEEDED` transaction in the open shift.
 * - `BANK_TRANSFER` creates a `PENDING` transaction in the open shift.
 *
 * Acquires locks in the shared order (`shift -> transaction -> rental -> order
 * -> allocation -> refund request`) and returns the existing linked transaction
 * on replay without inserting a second row, even after the original shift closes.
 * When `requestKey` is supplied on replay, it must match the stored key and
 * fingerprint or the call rejects with `409 DUPLICATE_IDENTIFIER`.
 */
export async function createRefundTransactionForRequest(
  tx: Transaction,
  input: CreateRefundTransactionInput,
): Promise<CreateRefundTransactionResult> {
  const allocationId = await findRefundRequestAllocationId(
    tx,
    input.refundRequestId,
  );
  if (allocationId === null) {
    throw new ApiError(404, "REFUND_REQUEST_NOT_FOUND");
  }
  const locked = await lockAllocationForRefund(tx, {
    allocationId,
    requireShift: false,
    lockOpenShift: true,
    lockOwners: true,
  });
  if (locked === null) {
    throw new ApiError(404, "PAYMENT_ALLOCATION_NOT_FOUND");
  }
  const request = await lockRefundRequestRow(tx, input.refundRequestId);
  if (request === null) {
    throw new ApiError(404, "REFUND_REQUEST_NOT_FOUND");
  }
  if (request.refundTransactionId !== null) {
    return replayLinkedRefundTransaction(tx, request.refundTransactionId, input);
  }
  const openShiftId = assertRefundRequestExecutable(locked, request, input);
  const { balance } = locked;
  const status: TransactionStatus =
    balance.paymentMethod === "CASH" ? "SUCCEEDED" : "PENDING";
  try {
    const created = await createRefundTransactionAndLink(tx, {
      refundRequestId: request.id,
      receivedInShiftId: openShiftId,
      method: balance.paymentMethod,
      amount: request.amount,
      status,
      transferContent: input.transferContent ?? null,
      requestKey: input.requestKey ?? null,
      requestFingerprint: input.requestFingerprint ?? null,
      targetOrderId: balance.originalOrderId,
    });
    return { transaction: created, created: true };
  } catch (error) {
    if (isUniqueConflict(error)) {
      throw new ApiError(
        409,
        "DUPLICATE_IDENTIFIER",
        "Refund transaction or request key already exists.",
      );
    }
    throw error;
  }
}

async function replayFinalizedBankRefund(
  tx: Transaction,
  payment: { id: number; bankReference: string | null },
  normalizedRef: string | undefined,
): Promise<FinalizePendingBankRefundResult> {
  if (
    normalizedRef !== undefined &&
    payment.bankReference !== normalizedRef
  ) {
    throw new ApiError(
      409,
      "PAYMENT_NOT_RECONCILABLE",
      "Refund transaction is already finalized with a different bank reference.",
    );
  }
  const existing = await findRefundTransactionById(tx, payment.id);
  if (existing === null) {
    throw new ApiError(404, "PAYMENT_TRANSACTION_NOT_FOUND");
  }
  return { transaction: existing, finalized: false };
}

function resolveSucceededRefundShiftId(
  input: Extract<FinalizePendingBankRefundInput, { outcome: "SUCCEEDED" }>,
  paymentShiftId: number | null,
  openShiftId: number | null,
  normalizedRef: string | undefined,
): number {
  if (normalizedRef === undefined) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      "Bank reference is required to complete a bank-transfer refund.",
    );
  }
  const shiftId =
    input.receivedInShiftId ?? paymentShiftId ?? openShiftId ?? null;
  if (shiftId === null) {
    throw new ApiError(409, "SHIFT_NOT_OPEN");
  }
  return shiftId;
}

/**
 * Finalize a `PENDING` bank-transfer `REFUND` transaction to `SUCCEEDED` or
 * `RETURNED`. Requires a unique `bankReference` on `SUCCEEDED`, and validates
 * uniqueness whenever a `bankReference` is supplied on `RETURNED`.
 */
export async function finalizePendingBankRefundTransaction(
  tx: Transaction,
  input: FinalizePendingBankRefundInput,
): Promise<FinalizePendingBankRefundResult> {
  const locks = await acquirePaymentLocks(tx, {
    requireShift: false,
    lockOpenShift: input.outcome === "SUCCEEDED",
    transactionId: input.transactionId,
  });
  const payment = locks.transaction;
  if (payment === null) {
    throw new ApiError(404, "PAYMENT_TRANSACTION_NOT_FOUND");
  }
  if (payment.kind !== "REFUND" || payment.method !== "BANK_TRANSFER") {
    throw new ApiError(
      409,
      "PAYMENT_NOT_RECONCILABLE",
      "Only bank-transfer refund transactions can be finalized through this seam.",
    );
  }
  const normalizedRef =
    input.bankReference === undefined || input.bankReference === null
      ? undefined
      : normalizeBankReference(input.bankReference);
  if (payment.status === input.outcome) {
    return replayFinalizedBankRefund(tx, payment, normalizedRef);
  }
  if (payment.status !== "PENDING") {
    throw new ApiError(
      409,
      "PAYMENT_NOT_RECONCILABLE",
      "Only pending bank-transfer refund transactions can be finalized.",
    );
  }
  const receivedInShiftId =
    input.outcome === "SUCCEEDED"
      ? resolveSucceededRefundShiftId(
          input,
          payment.receivedInShiftId,
          locks.shift?.id ?? null,
          normalizedRef,
        )
      : undefined;
  if (normalizedRef !== undefined) {
    await assertBankReferenceAvailable(tx, normalizedRef, payment.id);
  }
  try {
    const updated = await finalizeBankRefundTransactionRow(tx, {
      transactionId: payment.id,
      status: input.outcome,
      bankReference: normalizedRef,
      receivedInShiftId,
      reconciliationNote: input.reconciliationNote ?? null,
    });
    return { transaction: updated, finalized: true };
  } catch (error) {
    if (isUniqueConflict(error)) {
      throw new ApiError(
        409,
        "DUPLICATE_IDENTIFIER",
        "Bank reference is already recorded.",
      );
    }
    throw error;
  }
}

export type { OrderItemCollectionLockMeta, RefundTransactionRow };
