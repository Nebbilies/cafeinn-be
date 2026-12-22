import type { OrderStatus } from "../../generated/prisma/enums.ts";
import { Prisma } from "../../generated/prisma/client.ts";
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
export function findOrderCollectedAllocations(tx: Transaction, orderId: number) {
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

const rentalChainOrderFields = {
  id: true,
  status: true,
  orderItems: {
    select: {
      quantity: true,
      preparedQuantity: true,
      cancelledQuantity: true,
      unitPrice: true,
    },
  },
  eventSurcharges: { select: { amount: true } },
  roomRentals: { select: { amount: true } },
} as const;

export type RentalChainOrderRecord = Prisma.OrderGetPayload<{
  select: typeof rentalChainOrderFields;
}>;

/** Every order serving any rental in a transfer chain, ordered oldest first. */
export function findOrdersForRentalChain(
  tx: Transaction,
  rentalIds: readonly number[],
): Promise<RentalChainOrderRecord[]> {
  if (rentalIds.length === 0) return Promise.resolve([]);
  const ids = [...rentalIds];
  return tx.order.findMany({
    where: {
      OR: [
        { roomRentalId: { in: ids } },
        { roomRentals: { some: { id: { in: ids } } } },
      ],
    },
    orderBy: { id: "asc" },
    select: rentalChainOrderFields,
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

/** The rental reference is assigned at order creation, including for transferred stays. */
export async function findOrderRentalId(tx: Transaction, orderId: number) {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { roomRentalId: true },
  });
  return order?.roomRentalId ?? null;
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

/** Lock multiple order rows in ascending ID order in one statement to avoid deadlocks. */
export async function lockOrderRows(
  tx: Transaction,
  orderIds: readonly number[],
): Promise<{ id: number; status: OrderStatus }[]> {
  if (orderIds.length === 0) return [];
  const rows = await tx.$queryRaw<{ id: number | bigint; status: OrderStatus }[]>(
    Prisma.sql`SELECT id, status FROM orders WHERE id IN (${Prisma.join([...orderIds])}) ORDER BY id ASC FOR UPDATE`,
  );
  return rows.map((row) => ({ id: Number(row.id), status: row.status }));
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
