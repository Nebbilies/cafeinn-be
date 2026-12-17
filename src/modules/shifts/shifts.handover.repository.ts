import type { Prisma } from "../../generated/prisma/client.ts";
import type { Transaction } from "../../database/transaction.ts";
import { CASHIER_SHIFT_ENTITY_TYPE, PENDING_HANDOVER_REFUND_STATUSES } from "./constants/shifts.constants.ts";

/** Collections that count toward an order's or rental's net collected amount. */
const collectedAllocations = {
  select: {
    amount: true,
    refundRequests: {
      where: { status: "COMPLETED" as const },
      select: { amount: true },
    },
  },
  where: { transaction: { kind: "COLLECTION", status: "SUCCEEDED" } },
} as const;

const openOrderSelect = {
  id: true,
  serviceType: true,
  totalAmount: true,
  createdAt: true,
  paymentAllocations: collectedAllocations,
} satisfies Prisma.OrderSelect;

const activeRentalSelect = {
  id: true,
  roomId: true,
  roomBookingId: true,
  contactName: true,
  checkedInAt: true,
  expectedCheckoutAt: true,
  amount: true,
  paymentAllocations: collectedAllocations,
} satisfies Prisma.RoomRentalSelect;

const unresolvedRefundSelect = {
  id: true,
  allocationId: true,
  amount: true,
  reason: true,
  status: true,
  createdAt: true,
} satisfies Prisma.RefundRequestSelect;

const reconciliationTransactionSelect = {
  id: true,
  receivedInShiftId: true,
  kind: true,
  method: true,
  amount: true,
  status: true,
  createdAt: true,
} satisfies Prisma.PaymentTransactionSelect;

export type PendingOrderRow = Prisma.OrderGetPayload<{
  select: typeof openOrderSelect;
}>;
export type PendingRoomRentalRow = Prisma.RoomRentalGetPayload<{
  select: typeof activeRentalSelect;
}>;
export type PendingRefundRequestRow = Prisma.RefundRequestGetPayload<{
  select: typeof unresolvedRefundSelect;
}>;
export type ReconciliationTransactionRow = Prisma.PaymentTransactionGetPayload<{
  select: typeof reconciliationTransactionSelect;
}>;

export type PendingHandoverRows = {
  orders: PendingOrderRow[];
  roomRentals: PendingRoomRentalRow[];
  refundRequests: PendingRefundRequestRow[];
  reconciliationTransactions: ReconciliationTransactionRow[];
};

/** Every open order, with the succeeded collections already allocated to it. */
export function findOpenOrdersForHandover(tx: Transaction) {
  return tx.order.findMany({
    where: { status: "OPEN" },
    select: openOrderSelect,
    orderBy: { id: "asc" },
  });
}

/** Active room rentals have not checked out yet, whether or not the charge is final. */
export function findActiveRentalsForHandover(tx: Transaction) {
  return tx.roomRental.findMany({
    where: { checkedOutAt: null },
    select: activeRentalSelect,
    orderBy: { id: "asc" },
  });
}

/** Refund requests that are still unresolved, in any approval or failure state. */
export function findUnresolvedRefundRequests(tx: Transaction) {
  return tx.refundRequest.findMany({
    where: { status: { in: [...PENDING_HANDOVER_REFUND_STATUSES] } },
    select: unresolvedRefundSelect,
    orderBy: { id: "asc" },
  });
}

export function findReconciliationTransactions(tx: Transaction) {
  return tx.paymentTransaction.findMany({
    where: { status: "RECONCILIATION_REQUIRED" },
    select: reconciliationTransactionSelect,
    orderBy: { id: "asc" },
  });
}

/**
 * Read-only pending handover work. Close captures this exact snapshot inside its
 * transaction and serializes it into `SHIFT_CLOSED.details.handover`; no order,
 * rental, refund, or transaction state is changed here.
 */
export async function findPendingHandover(
  tx: Transaction,
): Promise<PendingHandoverRows> {
  const orders = await findOpenOrdersForHandover(tx);
  const roomRentals = await findActiveRentalsForHandover(tx);
  const refundRequests = await findUnresolvedRefundRequests(tx);
  const reconciliationTransactions = await findReconciliationTransactions(tx);
  return { orders, roomRentals, refundRequests, reconciliationTransactions };
}

/** The `details` payload of the latest close audit row for a shift, if any. */
export function findShiftClosedAuditDetails(tx: Transaction, shiftId: number) {
  return tx.auditLog.findFirst({
    where: {
      action: "SHIFT_CLOSED",
      entityType: CASHIER_SHIFT_ENTITY_TYPE,
      entityKey: { path: "$.id", equals: shiftId },
    },
    orderBy: { id: "desc" },
    select: { details: true },
  });
}
