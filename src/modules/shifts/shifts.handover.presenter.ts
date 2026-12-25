import type { Prisma } from "../../generated/prisma/client.ts";
import type { RefundStatus } from "../../generated/prisma/enums.ts";
import { PENDING_HANDOVER_REFUND_STATUSES } from "./constants/shifts.constants.ts";
import type { PendingHandoverRows, ReconciliationTransactionRow } from "./shifts.handover.repository.ts";
import { acceptedHandover, pendingHandover, type PendingHandoverDto } from "./shifts.schema.ts";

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

function unresolvedRefundStatus(status: RefundStatus) {
  const pending = PENDING_HANDOVER_REFUND_STATUSES.find((candidate) => candidate === status);
  if (pending === undefined) throw new Error("Unexpected unresolved refund status");
  return pending;
}

function transactionFields(row: ReconciliationTransactionRow) {
  return {
    id: row.id,
    receivedInShiftId: row.receivedInShiftId,
    amount: row.amount,
    createdAt: row.createdAt.toISOString(),
  };
}

/**
 * Live pending handover list. Closing a shift serializes this same payload into
 * the `SHIFT_CLOSED` audit details, so the preview and the preserved close
 * summary stay one contract.
 */
export function pendingHandoverDto(rows: PendingHandoverRows): PendingHandoverDto {
  return {
    orders: rows.orders.map((order) => {
      const collectedAmount = order.collectedAmount;
      return {
        id: order.id,
        serviceType: order.serviceType,
        status: order.status,
        remainingPrepUnits: order.remainingPrepUnits,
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
      ...transactionFields(transaction),
      kind: transaction.kind,
      method: transaction.method,
      status: "RECONCILIATION_REQUIRED",
    })),
    pendingQrTransactions: rows.pendingQrTransactions.map((transaction) => ({
      ...transactionFields(transaction),
      kind: transaction.kind,
      method: "BANK_TRANSFER",
      status: "PENDING",
    })),
  };
}

function withSource<T extends { id: number }>(
  live: readonly T[],
  preserved: readonly { id: number }[],
  sourceShiftId: number | null,
) {
  const priorIds = new Set(preserved.map((row) => row.id));
  return live.map((row) => ({ ...row, sourceShiftId: priorIds.has(row.id) ? sourceShiftId : null }));
}

export function acceptedHandoverDto(
  live: PendingHandoverDto,
  preserved: PendingHandoverDto | null,
  sourceShiftId: number | null,
  receivingShiftId: number,
) {
  const priorPayments = [
    ...(preserved?.reconciliationTransactions ?? []),
    ...(preserved?.pendingQrTransactions ?? []),
  ];
  return {
    sourceShiftId,
    receivingShiftId,
    work: {
      orders: withSource(live.orders, preserved?.orders ?? [], sourceShiftId),
      roomRentals: withSource(live.roomRentals, preserved?.roomRentals ?? [], sourceShiftId),
      refundRequests: withSource(live.refundRequests, preserved?.refundRequests ?? [], sourceShiftId),
      reconciliationTransactions: withSource(live.reconciliationTransactions, priorPayments, sourceShiftId),
      pendingQrTransactions: withSource(live.pendingQrTransactions, priorPayments, sourceShiftId),
    },
  };
}

export function preservedAcceptance(details: Prisma.JsonValue | null | undefined) {
  if (typeof details !== "object" || details === null || Array.isArray(details)) return null;
  const parsed = acceptedHandover.safeParse(details.acceptedHandover);
  return parsed.success ? parsed.data : null;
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
