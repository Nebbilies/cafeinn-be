import type { Prisma } from "../../generated/prisma/client.ts";
import type { OrderServiceType } from "../../generated/prisma/enums.ts";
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

type RawPendingOrderRow = {
  id: number;
  serviceType: OrderServiceType;
  status: "OPEN" | "PAID";
  totalAmount: bigint | number;
  createdAt: Date;
  remainingPrepUnits: Prisma.Decimal | bigint | number;
  collectedAmount: Prisma.Decimal | bigint | number;
};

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
  orders: Awaited<ReturnType<typeof findOrdersForHandover>>;
  roomRentals: PendingRoomRentalRow[];
  refundRequests: PendingRefundRequestRow[];
  reconciliationTransactions: ReconciliationTransactionRow[];
  pendingQrTransactions: ReconciliationTransactionRow[];
};

/** Open orders and paid orders that still have items to prepare. */
async function findOrdersForHandover(tx: Transaction) {
  const rows = await tx.$queryRaw<RawPendingOrderRow[]>`
    WITH prep AS (
      SELECT i.order_id, SUM(
        CAST(i.quantity AS SIGNED) - i.prepared_quantity - i.cancelled_quantity
      ) AS units
      FROM order_items i
      JOIN orders o ON o.id = i.order_id AND o.status IN ('OPEN', 'PAID')
      WHERE i.quantity > i.prepared_quantity + i.cancelled_quantity
      GROUP BY i.order_id
    ), pending_orders AS (
      SELECT o.id, o.service_type, o.status, o.total_amount, o.created_at,
             COALESCE(p.units, 0) AS remaining_prep_units
      FROM orders o
      LEFT JOIN prep p ON p.order_id = o.id
      WHERE o.status = 'OPEN' OR (o.status = 'PAID' AND p.units > 0)
    ), completed_refunds AS (
      SELECT allocation_id, SUM(amount) AS amount
      FROM refund_requests WHERE status = 'COMPLETED'
      GROUP BY allocation_id
    ), collected AS (
      SELECT a.original_order_id, SUM(CAST(a.amount AS SIGNED) - COALESCE(r.amount, 0)) AS amount
      FROM pending_orders o
      JOIN v_payment_allocation_orders a ON a.original_order_id = o.id
      LEFT JOIN completed_refunds r ON r.allocation_id = a.allocation_id
      WHERE a.transaction_kind = 'COLLECTION' AND a.transaction_status = 'SUCCEEDED'
      GROUP BY a.original_order_id
    )
    SELECT o.id, o.service_type AS serviceType, o.status, o.total_amount AS totalAmount,
           o.created_at AS createdAt, o.remaining_prep_units AS remainingPrepUnits,
           GREATEST(0, COALESCE(c.amount, 0)) AS collectedAmount
    FROM pending_orders o LEFT JOIN collected c ON c.original_order_id = o.id
    ORDER BY o.id
  `;
  return rows.map((row) => ({
    ...row,
    totalAmount: Number(row.totalAmount),
    remainingPrepUnits: Number(row.remainingPrepUnits),
    collectedAmount: Number(row.collectedAmount),
  }));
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

function findPendingTransactions(tx: Transaction) {
  return tx.paymentTransaction.findMany({
    where: { OR: [
      { status: "RECONCILIATION_REQUIRED" },
      { status: "PENDING", method: "BANK_TRANSFER", kind: "COLLECTION" },
    ] },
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
  const orders = await findOrdersForHandover(tx);
  const roomRentals = await findActiveRentalsForHandover(tx);
  const refundRequests = await findUnresolvedRefundRequests(tx);
  const transactions = await findPendingTransactions(tx);
  return {
    orders,
    roomRentals,
    refundRequests,
    reconciliationTransactions: transactions.filter((row) => row.status === "RECONCILIATION_REQUIRED"),
    pendingQrTransactions: transactions.filter((row) => row.status === "PENDING"),
  };
}

export function findShiftAudit(tx: Transaction, shiftId: number, action: "SHIFT_OPENED" | "SHIFT_CLOSED") {
  return tx.auditLog.findFirst({
    where: {
      action,
      entityType: CASHIER_SHIFT_ENTITY_TYPE,
      entityKey: { path: "$.id", equals: shiftId },
    },
    orderBy: { id: "desc" },
    select: { details: true, employee: { select: { id: true, fullName: true } } },
  });
}
