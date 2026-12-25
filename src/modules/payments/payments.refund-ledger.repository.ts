import { Prisma } from "../../generated/prisma/client.ts";
import type {
  PaymentMethod,
  RefundStatus,
  TransactionKind,
  TransactionStatus,
} from "../../generated/prisma/enums.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { LockedPaymentTransaction } from "./payments.repository.ts";

export type RawLockedPaymentTransaction = {
  id: number | bigint;
  receivedInShiftId: number | bigint | null;
  kind: TransactionKind;
  method: PaymentMethod;
  amount: number | bigint;
  status: TransactionStatus;
  targetOrderId: number | bigint | null;
  bankReference: string | null;
  expiresAt: Date | null;
};

export type LockedRefundRequest = {
  id: number;
  allocationId: number;
  amount: number;
  status: RefundStatus;
  refundTransactionId: number | null;
};

export type AllocationLockMeta = {
  id: number;
  transactionId: number;
  orderId: number | null;
  eventSurchargeId: number | null;
  roomRentalId: number | null;
  originalOrderId: number | null;
};

export type RefundStatusTotal = {
  status: RefundStatus;
  amount: number;
};

export type AllocationRefundTotalsRow = {
  id: number;
  transactionId: number;
  amount: number;
  orderId: number | null;
  eventSurchargeId: number | null;
  roomRentalId: number | null;
  originalOrderId: number | null;
  transaction: {
    kind: TransactionKind;
    status: TransactionStatus;
    method: PaymentMethod;
    amount: number;
  };
  refundTotals: RefundStatusTotal[];
};

const refundTransactionFields = {
  id: true,
  receivedInShiftId: true,
  kind: true,
  method: true,
  amount: true,
  status: true,
  cashTendered: true,
  bankReference: true,
  transferContent: true,
  requestKey: true,
  requestFingerprint: true,
  targetOrderId: true,
  reconciliationNote: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type RefundTransactionRow = Prisma.PaymentTransactionGetPayload<{
  select: typeof refundTransactionFields;
}>;

function toLockedPaymentTransaction(
  row: RawLockedPaymentTransaction,
): LockedPaymentTransaction {
  return {
    id: Number(row.id),
    receivedInShiftId:
      row.receivedInShiftId === null ? null : Number(row.receivedInShiftId),
    kind: row.kind,
    method: row.method,
    amount: Number(row.amount),
    status: row.status,
    targetOrderId:
      row.targetOrderId === null ? null : Number(row.targetOrderId),
    bankReference: row.bankReference,
    expiresAt: row.expiresAt,
  };
}

export function resolveOriginalOrderId(row: {
  orderId: number | null;
  eventSurcharge: { orderId: number | null } | null;
  roomRental: { roomChargeOrderId: number | null } | null;
}): number | null {
  if (row.orderId !== null) return row.orderId;
  if (row.eventSurcharge !== null) return row.eventSurcharge.orderId;
  return row.roomRental?.roomChargeOrderId ?? null;
}

/** Lock multiple payment transaction rows in one ascending `FOR UPDATE` query. */
export async function lockPaymentTransactionRows(
  tx: Transaction,
  transactionIds: readonly number[],
): Promise<Map<number, LockedPaymentTransaction>> {
  const locked = new Map<number, LockedPaymentTransaction>();
  if (transactionIds.length === 0) return locked;
  const rows = await tx.$queryRaw<RawLockedPaymentTransaction[]>`
    SELECT id,
           received_in_shift_id AS receivedInShiftId,
           kind,
           method,
           amount,
           status,
           target_order_id AS targetOrderId,
           bank_reference AS bankReference,
           expires_at AS expiresAt
    FROM payment_transactions
    WHERE id IN (${Prisma.join(transactionIds)})
    ORDER BY id ASC
    FOR UPDATE`;
  for (const row of rows) {
    const mapped = toLockedPaymentTransaction(row);
    locked.set(mapped.id, mapped);
  }
  return locked;
}

/** Lock multiple payment allocation rows in one ascending `FOR UPDATE` query. */
export async function lockPaymentAllocationRows(
  tx: Transaction,
  allocationIds: readonly number[],
): Promise<number[]> {
  if (allocationIds.length === 0) return [];
  const rows = await tx.$queryRaw<{ id: number | bigint }[]>`
    SELECT id
    FROM payment_allocations
    WHERE id IN (${Prisma.join(allocationIds)})
    ORDER BY id ASC
    FOR UPDATE`;
  return rows.map((row) => Number(row.id));
}

/** Lock one refund request row `FOR UPDATE` inside the caller's transaction. */
export async function lockRefundRequestRow(
  tx: Transaction,
  refundRequestId: number,
): Promise<LockedRefundRequest | null> {
  const [row] = await tx.$queryRaw<
    {
      id: number | bigint;
      allocationId: number | bigint;
      amount: number | bigint;
      status: RefundStatus;
      refundTransactionId: number | bigint | null;
    }[]
  >`
    SELECT id,
           allocation_id AS allocationId,
           amount,
           status,
           refund_transaction_id AS refundTransactionId
    FROM refund_requests
    WHERE id = ${refundRequestId}
    FOR UPDATE`;
  if (row === undefined) return null;
  return {
    id: Number(row.id),
    allocationId: Number(row.allocationId),
    amount: Number(row.amount),
    status: row.status,
    refundTransactionId:
      row.refundTransactionId === null ? null : Number(row.refundTransactionId),
  };
}

/** Read immutable owner identifiers for one allocation prior to acquiring locks. */
export async function findAllocationLockMeta(
  tx: Transaction,
  allocationId: number,
): Promise<AllocationLockMeta | null> {
  const row = await tx.paymentAllocation.findUnique({
    where: { id: allocationId },
    select: {
      id: true,
      transactionId: true,
      orderId: true,
      eventSurchargeId: true,
      roomRentalId: true,
      eventSurcharge: { select: { orderId: true } },
      roomRental: { select: { roomChargeOrderId: true } },
    },
  });
  if (row === null) return null;
  return {
    id: row.id,
    transactionId: row.transactionId,
    orderId: row.orderId,
    eventSurchargeId: row.eventSurchargeId,
    roomRentalId: row.roomRentalId,
    originalOrderId: resolveOriginalOrderId(row),
  };
}

/** Read the target allocation ID of one refund request prior to acquiring locks. */
export async function findRefundRequestAllocationId(
  tx: Transaction,
  refundRequestId: number,
): Promise<number | null> {
  const row = await tx.refundRequest.findUnique({
    where: { id: refundRequestId },
    select: { allocationId: true },
  });
  return row?.allocationId ?? null;
}

/** Ordered lock identifiers for an order's succeeded `ORDER_ITEMS` collections. */
export type OrderItemCollectionLockMeta = {
  transactionIds: number[];
  /** Allocation IDs ordered oldest-first (`t.created_at ASC, t.id ASC, a.id ASC`). */
  allocationIds: number[];
};

/**
 * List every `ORDER_ITEMS` allocation on one order backed by a `SUCCEEDED`
 * `COLLECTION` transaction, ordered oldest-first.
 */
export async function findOrderItemCollectionLockMeta(
  tx: Transaction,
  orderId: number,
): Promise<OrderItemCollectionLockMeta> {
  const rows = await tx.$queryRaw<
    { allocationId: number | bigint; transactionId: number | bigint }[]
  >`
    SELECT a.id AS allocationId,
           a.transaction_id AS transactionId
    FROM payment_allocations a
    JOIN payment_transactions t ON t.id = a.transaction_id
    WHERE a.order_id = ${orderId}
      AND t.kind = 'COLLECTION'
      AND t.status = 'SUCCEEDED'
    ORDER BY t.created_at ASC, t.id ASC, a.id ASC`;
  const transactionIds: number[] = [];
  const seenTx = new Set<number>();
  const allocationIds: number[] = [];
  for (const row of rows) {
    const txId = Number(row.transactionId);
    if (!seenTx.has(txId)) {
      seenTx.add(txId);
      transactionIds.push(txId);
    }
    allocationIds.push(Number(row.allocationId));
  }
  return { transactionIds, allocationIds };
}

/** Read multiple allocations, their parent transactions, and summed refund requests by status. */
export async function findAllocationsRefundTotals(
  tx: Transaction,
  allocationIds: readonly number[],
): Promise<AllocationRefundTotalsRow[]> {
  const uniqueIds = [...new Set(allocationIds)];
  if (uniqueIds.length === 0) return [];
  const rows = await tx.paymentAllocation.findMany({
    where: { id: { in: uniqueIds } },
    select: {
      id: true,
      transactionId: true,
      amount: true,
      orderId: true,
      eventSurchargeId: true,
      roomRentalId: true,
      eventSurcharge: { select: { orderId: true } },
      roomRental: { select: { roomChargeOrderId: true } },
      transaction: {
        select: { kind: true, status: true, method: true, amount: true },
      },
    },
  });
  if (rows.length === 0) return [];
  const groups = await tx.refundRequest.groupBy({
    by: ["allocationId", "status"],
    where: { allocationId: { in: rows.map((row) => row.id) } },
    _sum: { amount: true },
  });
  const totalsByAllocation = new Map<number, RefundStatusTotal[]>();
  for (const group of groups) {
    const list = totalsByAllocation.get(group.allocationId) ?? [];
    list.push({
      status: group.status,
      amount: Number(group._sum.amount ?? 0),
    });
    totalsByAllocation.set(group.allocationId, list);
  }
  return rows.map((row) => ({
    id: row.id,
    transactionId: row.transactionId,
    amount: row.amount,
    orderId: row.orderId,
    eventSurchargeId: row.eventSurchargeId,
    roomRentalId: row.roomRentalId,
    originalOrderId: resolveOriginalOrderId(row),
    transaction: row.transaction,
    refundTotals: totalsByAllocation.get(row.id) ?? [],
  }));
}

/** Read one allocation, its parent transaction, and summed refund requests by status. */
export async function findAllocationRefundTotals(
  tx: Transaction,
  allocationId: number,
): Promise<AllocationRefundTotalsRow | null> {
  const [row] = await findAllocationsRefundTotals(tx, [allocationId]);
  return row ?? null;
}

/** Read one refund transaction row by ID. */
export function findRefundTransactionById(
  tx: Transaction,
  transactionId: number,
): Promise<RefundTransactionRow | null> {
  return tx.paymentTransaction.findUnique({
    where: { id: transactionId },
    select: refundTransactionFields,
  });
}

export type CreateRefundTransactionRowInput = {
  refundRequestId: number;
  receivedInShiftId: number;
  method: PaymentMethod;
  amount: number;
  status: TransactionStatus;
  transferContent: string | null;
  requestKey: string | null;
  requestFingerprint: string | null;
  targetOrderId: number | null;
};

/**
 * Insert one `REFUND` `PaymentTransaction` with `cashTendered = null` and link
 * it uniquely from `refund_requests.refund_transaction_id` inside the caller's
 * transaction.
 */
export async function createRefundTransactionAndLink(
  tx: Transaction,
  input: CreateRefundTransactionRowInput,
): Promise<RefundTransactionRow> {
  const created = await tx.paymentTransaction.create({
    data: {
      receivedInShiftId: input.receivedInShiftId,
      kind: "REFUND",
      method: input.method,
      amount: input.amount,
      status: input.status,
      cashTendered: null,
      transferContent: input.transferContent,
      requestKey: input.requestKey,
      requestFingerprint: input.requestFingerprint,
      targetOrderId: input.targetOrderId,
    },
    select: refundTransactionFields,
  });
  await tx.refundRequest.update({
    where: { id: input.refundRequestId },
    data: { refundTransactionId: created.id },
    select: { id: true },
  });
  return created;
}

export type FinalizeBankRefundRowInput = {
  transactionId: number;
  status: "SUCCEEDED" | "RETURNED";
  bankReference?: string;
  receivedInShiftId?: number;
  reconciliationNote: string | null;
};

/** Update a locked pending bank-transfer refund transaction to its final outcome. */
export function finalizeBankRefundTransactionRow(
  tx: Transaction,
  input: FinalizeBankRefundRowInput,
): Promise<RefundTransactionRow> {
  return tx.paymentTransaction.update({
    where: { id: input.transactionId },
    data: {
      status: input.status,
      reconciliationNote: input.reconciliationNote,
      ...(input.bankReference === undefined
        ? {}
        : { bankReference: input.bankReference }),
      ...(input.receivedInShiftId === undefined
        ? {}
        : { receivedInShiftId: input.receivedInShiftId }),
    },
    select: refundTransactionFields,
  });
}
