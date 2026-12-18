import type { OrderStatus } from "../../generated/prisma/enums.ts";
import type { Prisma } from "../../generated/prisma/client.ts";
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

const orderDetailFields = {
  id: true,
  serviceType: true,
  status: true,
  diningTableId: true,
  roomRentalId: true,
  createdInShiftId: true,
  createdAt: true,
  updatedAt: true,
  orderItems: {
    orderBy: { id: "asc" as const },
    select: {
      id: true,
      menuItemId: true,
      quantity: true,
      preparedQuantity: true,
      cancelledQuantity: true,
      unitPrice: true,
      notes: true,
      createdAt: true,
      menuItem: { select: { name: true } },
    },
  },
  eventSurcharges: {
    orderBy: { id: "asc" as const },
    select: { id: true, amount: true },
  },
  roomRentals: {
    orderBy: { id: "asc" as const },
    select: { id: true, roomId: true, amount: true },
  },
} as const;

export type OrderDetailRecord = {
  order: Prisma.OrderGetPayload<{ select: typeof orderDetailFields }>;
  paymentAllocations: Awaited<
    ReturnType<typeof findOrderCollectedAllocations>
  >;
};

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

/**
 * Everything the order read view shows in one snapshot: identity and service
 * context, the money sources the total is derived from, and lines ordered by
 * insertion so an add-on round always follows the lines it came after.
 */
export async function findOrderDetail(
  tx: Transaction,
  orderId: number,
): Promise<OrderDetailRecord | null> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: orderDetailFields,
  });
  if (order === null) return null;
  return { order, paymentAllocations: await findOrderCollectedAllocations(tx, orderId) };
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

/** Oldest open order already serving this dining table. */
export function findOpenOrderForDiningTable(
  tx: Transaction,
  diningTableId: number,
): Promise<{ id: number } | null> {
  return tx.order.findFirst({
    where: { status: "OPEN", diningTableId },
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
