import type { Prisma } from "../../generated/prisma/client.ts";
import type { Transaction } from "../../database/transaction.ts";
import {
  findOrderQrIntent,
  findOrderReconciliationId,
} from "./payments.repository.ts";

const orderDisplayFields = {
  id: true,
  status: true,
  serviceType: true,
  createdAt: true,
  updatedAt: true,
  orderItems: {
    orderBy: { id: "asc" as const },
    select: {
      id: true,
      quantity: true,
      cancelledQuantity: true,
      unitPrice: true,
      menuItem: { select: { name: true } },
    },
  },
  eventSurcharges: {
    orderBy: { id: "asc" as const },
    select: { id: true, unitPrice: true, amount: true },
  },
  roomRentals: {
    orderBy: { id: "asc" as const },
    select: {
      id: true,
      checkedInAt: true,
      checkedOutAt: true,
      amount: true,
      room: { select: { code: true, name: true } },
    },
  },
} as const;

export type OrderDisplayRow = Prisma.OrderGetPayload<{
  select: typeof orderDisplayFields;
}>;

export type OrderDisplayQrIntentRow = {
  transactionId: number;
  amount: number;
  transferContent: string;
  qrPayload: string;
  expiresAt: Date;
  createdAt: Date;
};

/**
 * One consistent read snapshot of the order header, bill lines, confirmed
 * collection total, reconciliation presence, and active QR intent needed to
 * render a guest display projection. Guest contact fields and internal notes
 * are deliberately absent from every select.
 */
export type OrderDisplaySnapshot = {
  order: OrderDisplayRow;
  collectedAmount: number;
  hasReconciliation: boolean;
  qrIntent: OrderDisplayQrIntentRow | null;
};

async function findOrderDisplayQrIntent(
  tx: Transaction,
  orderId: number,
  now: Date,
): Promise<OrderDisplayQrIntentRow | null> {
  const row = await findOrderQrIntent(tx, orderId, now);
  if (
    row === null ||
    row.transferContent === null ||
    row.qrPayload === null ||
    row.expiresAt === null
  ) {
    return null;
  }
  return {
    transactionId: row.id,
    amount: row.amount,
    transferContent: row.transferContent,
    qrPayload: row.qrPayload,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  };
}

/**
 * Read everything required for one order's display projection inside the
 * caller's repeatable-read transaction. Returns `null` when the order does not
 * exist so callers can map `404 ORDER_NOT_FOUND`.
 */
export async function findOrderDisplaySnapshot(
  tx: Transaction,
  orderId: number,
  now: Date,
): Promise<OrderDisplaySnapshot | null> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: orderDisplayFields,
  });
  if (order === null) return null;

  const allocationTotals = await tx.paymentAllocation.aggregate({
    where: {
      transaction: { kind: "COLLECTION", status: "SUCCEEDED" },
      OR: [
        { orderId },
        { eventSurcharge: { is: { orderId } } },
        { roomRental: { is: { roomChargeOrderId: orderId } } },
      ],
    },
    _sum: { amount: true },
  });

  const reconciliation = await findOrderReconciliationId(tx, orderId);

  return {
    order,
    collectedAmount: allocationTotals._sum.amount ?? 0,
    hasReconciliation: reconciliation !== null,
    qrIntent: await findOrderDisplayQrIntent(tx, orderId, now),
  };
}
