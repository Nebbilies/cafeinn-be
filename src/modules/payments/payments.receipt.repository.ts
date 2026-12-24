import { Prisma } from "../../generated/prisma/client.ts";
import type { Transaction } from "../../database/transaction.ts";

const receiptTransactionFields = {
  id: true,
  kind: true,
  method: true,
  status: true,
  amount: true,
  cashTendered: true,
  transferContent: true,
  bankReference: true,
  targetOrderId: true,
  createdAt: true,
} as const;

const receiptFields = {
  id: true,
  transactionId: true,
  snapshot: true,
  originalDeliveryState: true,
  createdAt: true,
} as const;

const receiptItemFields = {
  orderBy: { id: "asc" as const },
  select: {
    id: true,
    quantity: true,
    cancelledQuantity: true,
    unitPrice: true,
    menuItem: { select: { name: true } },
  },
} as const;

const receiptSourceFields = {
  ...receiptTransactionFields,
  receipt: { select: receiptFields },
  paymentAllocations: {
    orderBy: { id: "asc" as const },
    select: {
      id: true,
      amount: true,
      orderId: true,
      eventSurchargeId: true,
      roomRentalId: true,
      order: {
        select: {
          id: true,
          orderItems: receiptItemFields,
        },
      },
      eventSurcharge: {
        select: {
          id: true,
          checkInId: true,
          orderId: true,
          unitPrice: true,
          amount: true,
        },
      },
      roomRental: {
        select: {
          id: true,
          roomId: true,
          roomChargeOrderId: true,
          checkedInAt: true,
          checkedOutAt: true,
          amount: true,
          room: { select: { code: true, name: true } },
        },
      },
    },
  },
} as const;

export type ReceiptTransactionRow = Prisma.PaymentTransactionGetPayload<{
  select: typeof receiptTransactionFields;
}>;

export type ReceiptRow = Prisma.ReceiptGetPayload<{
  select: typeof receiptFields;
}>;

/**
 * One payment transaction with its issued receipt (when present) and every
 * allocation joined to the order items, event surcharges, and room charges
 * needed to render the document.
 */
export type ReceiptSourceRow = Prisma.PaymentTransactionGetPayload<{
  select: typeof receiptSourceFields;
}>;

export type ReceiptSourceAllocation =
  ReceiptSourceRow["paymentAllocations"][number];

export type ReceiptSourceOrderItem = NonNullable<
  NonNullable<ReceiptSourceAllocation["order"]>["orderItems"][number]
>;

const persistedReceiptFields = {
  ...receiptFields,
  transaction: { select: { amount: true } },
} as const;

export type PersistedReceiptRow = Prisma.ReceiptGetPayload<{
  select: typeof persistedReceiptFields;
}>;

/**
 * Read an issued receipt and its persisted snapshot without joining live order
 * items, menu item names, or refunds.
 */
export function findPersistedReceipt(
  tx: Transaction,
  transactionId: number,
): Promise<PersistedReceiptRow | null> {
  return tx.receipt.findUnique({
    where: { transactionId },
    select: persistedReceiptFields,
  });
}

/**
 * Insert one receipt with its issuance-time snapshot. The unique transaction
 * constraint makes concurrent issuance attempts fail with `P2002` instead of
 * creating a duplicate receipt.
 */
export function createReceiptRow(
  tx: Transaction,
  transactionId: number,
  snapshot: Prisma.InputJsonValue,
): Promise<ReceiptRow> {
  return tx.receipt.create({
    data: { transactionId, snapshot },
    select: receiptFields,
  });
}

export async function setReceiptSnapshotIfMissing(
  tx: Transaction,
  receiptId: number,
  snapshot: Prisma.InputJsonValue,
): Promise<boolean> {
  const result = await tx.receipt.updateMany({
    where: { id: receiptId, snapshot: { equals: Prisma.DbNull } },
    data: { snapshot },
  });
  return result.count === 1;
}

/**
 * Read one payment transaction together with its receipt and allocation
 * sources for issuance-time snapshotting (and legacy null-snapshot fallback).
 * Refunds are deliberately excluded so a later refund never rewrites a receipt.
 */
export function findReceiptWithSources(
  tx: Transaction,
  transactionId: number,
): Promise<ReceiptSourceRow | null> {
  return tx.paymentTransaction.findUnique({
    where: { id: transactionId },
    select: receiptSourceFields,
  });
}

/** Atomically claim the single original delivery before external dispatch. */
export async function claimOriginalReceiptDelivery(
  tx: Transaction,
  receiptId: number,
  claimId: string,
): Promise<boolean> {
  const result = await tx.receipt.updateMany({
    where: { id: receiptId, originalDeliveryState: "NOT_DELIVERED" },
    data: { originalDeliveryState: "PENDING", originalDeliveryClaimId: claimId },
  });
  return result.count === 1;
}

/** Release an original delivery claim after a definite dispatch failure. */
export async function releaseOriginalReceiptDeliveryClaim(
  tx: Transaction,
  receiptId: number,
  claimId: string,
): Promise<void> {
  await tx.receipt.updateMany({
    where: {
      id: receiptId,
      originalDeliveryState: "PENDING",
      originalDeliveryClaimId: claimId,
    },
    data: { originalDeliveryState: "NOT_DELIVERED", originalDeliveryClaimId: null },
  });
}

/** Finalize an original delivery claim after external dispatch succeeds. */
export async function markOriginalReceiptDelivered(
  tx: Transaction,
  receiptId: number,
  claimId: string,
): Promise<void> {
  await tx.receipt.update({
    where: {
      id: receiptId,
      originalDeliveryState: "PENDING",
      originalDeliveryClaimId: claimId,
    },
    data: { originalDeliveryState: "DELIVERED", originalDeliveryClaimId: null },
    select: { id: true },
  });
}
