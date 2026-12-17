import type { Prisma } from "../../generated/prisma/client.ts";
import type { RefundStatus } from "../../generated/prisma/enums.ts";
import type { PendingHandoverRows } from "./shifts.handover.repository.ts";
import { pendingHandover, type PendingHandoverDto } from "./shifts.schema.ts";

function sumNetCollected(
  allocations: readonly {
    amount: number;
    refundRequests: readonly { amount: number }[];
  }[],
) {
  const net = allocations.reduce((total, allocation) => {
    const refunded = allocation.refundRequests.reduce(
      (refundTotal, request) => refundTotal + request.amount,
      0,
    );
    return total + allocation.amount - refunded;
  }, 0);
  return Math.max(0, net);
}

function unresolvedRefundStatus(
  status: RefundStatus,
): "PENDING_APPROVAL" | "APPROVED" | "FAILED" {
  if (status === "PENDING_APPROVAL" || status === "APPROVED" || status === "FAILED") {
    return status;
  }
  throw new Error(`Unexpected unresolved refund status: ${status}`);
}

/**
 * Live pending handover list. Closing a shift serializes this same payload into
 * the `SHIFT_CLOSED` audit details, so the preview and the preserved close
 * summary stay one contract.
 */
export function pendingHandoverDto(rows: PendingHandoverRows): PendingHandoverDto {
  return {
    orders: rows.orders.map((order) => {
      const collectedAmount = sumNetCollected(order.paymentAllocations);
      return {
        id: order.id,
        serviceType: order.serviceType,
        status: "OPEN",
        totalAmount: order.totalAmount,
        collectedAmount,
        remainingAmount: Math.max(0, order.totalAmount - collectedAmount),
        createdAt: order.createdAt.toISOString(),
      };
    }),
    roomRentals: rows.roomRentals.map((rental) => {
      const collectedAmount = sumNetCollected(rental.paymentAllocations);
      return {
        id: rental.id,
        roomId: rental.roomId,
        roomBookingId: rental.roomBookingId,
        contactName: rental.contactName,
        checkedInAt: rental.checkedInAt.toISOString(),
        expectedCheckoutAt: rental.expectedCheckoutAt.toISOString(),
        totalAmount: rental.amount,
        collectedAmount,
        remainingAmount:
          rental.amount === null ? null : Math.max(0, rental.amount - collectedAmount),
      };
    }),
    refundRequests: rows.refundRequests.map((request) => ({
      id: request.id,
      allocationId: request.allocationId,
      status: unresolvedRefundStatus(request.status),
      amount: request.amount,
      reason: request.reason,
      createdAt: request.createdAt.toISOString(),
    })),
    reconciliationTransactions: rows.reconciliationTransactions.map((transaction) => ({
      id: transaction.id,
      receivedInShiftId: transaction.receivedInShiftId,
      kind: transaction.kind,
      method: transaction.method,
      amount: transaction.amount,
      status: "RECONCILIATION_REQUIRED",
      createdAt: transaction.createdAt.toISOString(),
    })),
  };
}

/** Safely read the handover snapshot preserved inside a close audit row. */
export function preservedHandoverDto(
  details: Prisma.JsonValue | null | undefined,
): PendingHandoverDto | null {
  if (typeof details !== "object" || details === null || Array.isArray(details)) {
    return null;
  }
  const parsed = pendingHandover.safeParse(details.handover);
  return parsed.success ? parsed.data : null;
}
