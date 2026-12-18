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
    { id: number | bigint; status: OrderStatus }[]
  >`SELECT id, status FROM orders WHERE id = ${orderId} FOR UPDATE`;
  if (row === undefined) return null;
  return { id: Number(row.id), status: row.status };
}

type OrderItemLockRow = {
  id: number;
  quantity: number | bigint;
  preparedQuantity: number | bigint;
  cancelledQuantity: number | bigint;
  notes: string | null;
};

/** One line of one order as locked for an edit. */
export type LockedOrderItem = {
  id: number;
  quantity: number;
  preparedQuantity: number;
  cancelledQuantity: number;
  notes: string | null;
};

/**
 * Lock one line of one order FOR UPDATE after its order row is locked. The order
 * row is always locked first, matching the preparation queue's lock order, so an
 * edit and a preparation write serialize instead of deadlocking. A line that
 * belongs to another order is reported as missing.
 */
export async function lockOrderItemRow(
  tx: Transaction,
  orderId: number,
  orderItemId: number,
): Promise<LockedOrderItem | null> {
  const [row] = await tx.$queryRaw<OrderItemLockRow[]>`
    SELECT id, quantity, prepared_quantity AS preparedQuantity,
           cancelled_quantity AS cancelledQuantity, notes
    FROM order_items WHERE id = ${orderItemId} AND order_id = ${orderId} FOR UPDATE`;
  if (row === undefined) return null;
  return {
    id: Number(row.id),
    quantity: Number(row.quantity),
    preparedQuantity: Number(row.preparedQuantity),
    cancelledQuantity: Number(row.cancelledQuantity),
    notes: row.notes,
  };
}

export function updateOrderItemLine(
  tx: Transaction,
  orderItemId: number,
  data: { quantity?: number; notes?: string | null },
) {
  return tx.orderItem.update({
    where: { id: orderItemId },
    data,
    select: { id: true },
  });
}

export function deleteOrderItemRow(tx: Transaction, orderItemId: number) {
  return tx.orderItem.delete({ where: { id: orderItemId }, select: { id: true } });
}

/** True when any cancellation request references this order line (FK ON DELETE RESTRICT). */
export async function hasOrderItemCancellationRequest(
  tx: Transaction,
  orderItemId: number,
): Promise<boolean> {
  const row = await tx.itemCancellationRequest.findFirst({
    where: { orderItemId },
    select: { id: true },
  });
  return row !== null;
}

export function updateOrderTotal(
  tx: Transaction,
  orderId: number,
  totalAmount: number,
) {
  return tx.order.update({
    where: { id: orderId },
    data: { totalAmount },
    select: { id: true, updatedAt: true },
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

/** A new dine-in order always starts OPEN, empty, and bound to the open shift. */
export function createDiningTableOrder(
  tx: Transaction,
  input: { createdInShiftId: number; diningTableId: number },
): Promise<{ id: number }> {
  return tx.order.create({
    data: {
      createdInShiftId: input.createdInShiftId,
      serviceType: "DINE_IN",
      diningTableId: input.diningTableId,
      status: "OPEN",
      totalAmount: 0,
    },
    select: { id: true },
  });
}

/** A takeaway order has neither a table nor a rental and is bound to the open shift. */
export function createTakeawayOrder(
  tx: Transaction,
  input: { createdInShiftId: number },
): Promise<{ id: number }> {
  return tx.order.create({
    data: {
      createdInShiftId: input.createdInShiftId,
      serviceType: "TAKEAWAY",
      status: "OPEN",
      totalAmount: 0,
    },
    select: { id: true },
  });
}

export const orderItemSnapshotFields = {
  id: true,
  menuItemId: true,
  quantity: true,
  preparedQuantity: true,
  cancelledQuantity: true,
  unitPrice: true,
  notes: true,
} as const;

export type OrderItemSnapshot = Prisma.OrderItemGetPayload<{
  select: typeof orderItemSnapshotFields;
}>;

/** Every line of one order in insertion order, as audited before and after a write. */
export function findOrderItemSnapshots(
  tx: Transaction,
  orderId: number,
): Promise<OrderItemSnapshot[]> {
  return tx.orderItem.findMany({
    where: { orderId },
    orderBy: { id: "asc" },
    select: orderItemSnapshotFields,
  });
}

/** Insert an add-on round as distinct rows so earlier price snapshots stay untouched. */
export function createOrderItems(
  tx: Transaction,
  data: Prisma.OrderItemCreateManyInput[],
) {
  return tx.orderItem.createMany({ data });
}

export function findOrderEntryKey(
  tx: Transaction,
  scope: string,
  requestKey: string,
) {
  return tx.orderIdempotencyKey.findUnique({
    where: { scope_requestKey: { scope, requestKey } },
    select: { id: true, requestFingerprint: true, orderId: true },
  });
}

export function createOrderEntryKey(
  tx: Transaction,
  data: {
    scope: string;
    requestKey: string;
    requestFingerprint: string;
    orderId?: number;
  },
) {
  return tx.orderIdempotencyKey.create({ data, select: { id: true } });
}

export function attachOrderEntryKeyOrder(
  tx: Transaction,
  id: number,
  orderId: number,
) {
  return tx.orderIdempotencyKey.update({
    where: { id },
    data: { orderId },
    select: { id: true },
  });
}
