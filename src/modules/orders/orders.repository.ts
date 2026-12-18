import type { OrderStatus } from "../../generated/prisma/enums.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { OrderAmountSources } from "./orders.summary.ts";

const orderAmountFields = {
  id: true,
  orderItems: {
    select: { quantity: true, cancelledQuantity: true, unitPrice: true },
  },
  eventSurcharges: { select: { amount: true } },
  roomRentals: { select: { amount: true } },
} as const;

const collectedAllocationFields = {
  amount: true,
  refundRequests: {
    where: { status: "COMPLETED" as const },
    select: { amount: true },
  },
} as const;

/**
 * Collections allocated to the order directly, to an event surcharge assigned to
 * it, or to a room rental it charges. Mirrors `v_payment_allocation_orders`
 * without repeating the full order total alongside its separate sources.
 */
function findOrderCollectedAllocations(tx: Transaction, orderId: number) {
  return tx.paymentAllocation.findMany({
    where: {
      transaction: { kind: "COLLECTION", status: "SUCCEEDED" },
      OR: [
        { orderId },
        { eventSurcharge: { is: { orderId } } },
        { roomRental: { is: { roomChargeOrderId: orderId } } },
      ],
    },
    select: collectedAllocationFields,
  });
}

export async function readOrderAmountSources(
  tx: Transaction,
  orderId: number,
): Promise<OrderAmountSources | null> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: orderAmountFields,
  });
  if (order === null) return null;
  const paymentAllocations = await findOrderCollectedAllocations(tx, orderId);
  return {
    orderItems: order.orderItems,
    eventSurcharges: order.eventSurcharges,
    roomRentals: order.roomRentals,
    paymentAllocations,
  };
}

/** Lock the order row and read its lifecycle state. */
export async function lockOrderRow(
  tx: Transaction,
  orderId: number,
): Promise<{ id: number; status: OrderStatus } | null> {
  const [row] = await tx.$queryRaw<
    { id: number; status: OrderStatus }[]
  >`SELECT id, status FROM orders WHERE id = ${orderId} FOR UPDATE`;
  return row ?? null;
}

export function updateOrderTotal(
  tx: Transaction,
  orderId: number,
  totalAmount: number,
) {
  return tx.order.update({
    where: { id: orderId },
    data: { totalAmount },
    select: { id: true },
  });
}

/** Oldest open order already serving any rental of this chain. */
export function findOpenOrderForRentalChain(
  tx: Transaction,
  rentalIds: readonly number[],
): Promise<{ id: number } | null> {
  return tx.order.findFirst({
    where: { status: "OPEN", roomRentalId: { in: [...rentalIds] } },
    orderBy: { id: "asc" },
    select: { id: true },
  });
}

export function createRoomChargeOrder(
  tx: Transaction,
  input: { createdInShiftId: number; roomRentalId: number },
): Promise<{ id: number }> {
  return tx.order.create({
    data: {
      createdInShiftId: input.createdInShiftId,
      serviceType: "STUDY_ROOM",
      roomRentalId: input.roomRentalId,
      status: "OPEN",
      totalAmount: 0,
    },
    select: { id: true },
  });
}
