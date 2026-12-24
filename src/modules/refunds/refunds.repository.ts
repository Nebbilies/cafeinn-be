import type { Transaction } from "../../database/transaction.ts";

export type OrderItemState = {
  id: number;
  orderId: number;
  menuItemId: number;
  quantity: number;
  preparedQuantity: number;
  cancelledQuantity: number;
  unitPrice: number;
};

export type StoredItemCancellation = {
  id: number;
  orderItemId: number;
  orderItemOrderId: number;
  employeeId: number | null;
  quantity: number;
  reason: string;
  requestFingerprint: string | null;
  createdAt: Date;
};

type LockedOrderItemRow = {
  id: number | bigint;
  orderId: number | bigint;
  menuItemId: number | bigint;
  quantity: number | bigint;
  preparedQuantity: number | bigint;
  cancelledQuantity: number | bigint;
  unitPrice: number | bigint;
};

type StoredCancellationRow = {
  id: number;
  orderItemId: number;
  employeeId: number | null;
  quantity: number;
  reason: string;
  requestFingerprint: string | null;
  createdAt: Date;
  orderItem: { orderId: number };
};

const storedCancellationFields = {
  id: true,
  orderItemId: true,
  employeeId: true,
  quantity: true,
  reason: true,
  requestFingerprint: true,
  createdAt: true,
  orderItem: { select: { orderId: true } },
} as const;

function toStoredItemCancellation(
  row: StoredCancellationRow,
): StoredItemCancellation {
  return {
    id: row.id,
    orderItemId: row.orderItemId,
    orderItemOrderId: row.orderItem.orderId,
    employeeId: row.employeeId,
    quantity: row.quantity,
    reason: row.reason,
    requestFingerprint: row.requestFingerprint,
    createdAt: row.createdAt,
  };
}

/** Lock one order item belonging to the order; callers already hold the order row lock. */
export async function lockOrderItemRow(
  tx: Transaction,
  orderId: number,
  orderItemId: number,
): Promise<OrderItemState | null> {
  const [row] = await tx.$queryRaw<LockedOrderItemRow[]>`
    SELECT id,
           order_id AS orderId,
           menu_item_id AS menuItemId,
           quantity,
           prepared_quantity AS preparedQuantity,
           cancelled_quantity AS cancelledQuantity,
           unit_price AS unitPrice
    FROM order_items
    WHERE id = ${orderItemId} AND order_id = ${orderId}
    FOR UPDATE`;
  if (row === undefined) return null;
  return {
    id: Number(row.id),
    orderId: Number(row.orderId),
    menuItemId: Number(row.menuItemId),
    quantity: Number(row.quantity),
    preparedQuantity: Number(row.preparedQuantity),
    cancelledQuantity: Number(row.cancelledQuantity),
    unitPrice: Number(row.unitPrice),
  };
}

export function findOrderItem(
  tx: Transaction,
  orderId: number,
  orderItemId: number,
): Promise<OrderItemState | null> {
  return tx.orderItem.findFirst({
    where: { id: orderItemId, orderId },
    select: {
      id: true,
      orderId: true,
      menuItemId: true,
      quantity: true,
      preparedQuantity: true,
      cancelledQuantity: true,
      unitPrice: true,
    },
  });
}

export async function findItemCancellationByRequestKey(
  tx: Transaction,
  requestKey: string,
): Promise<StoredItemCancellation | null> {
  const row = await tx.itemCancellationRequest.findUnique({
    where: { requestKey },
    select: storedCancellationFields,
  });
  return row === null ? null : toStoredItemCancellation(row);
}

export async function createItemCancellationRequest(
  tx: Transaction,
  data: {
    orderItemId: number;
    employeeId: number;
    quantity: number;
    reason: string;
    requestKey?: string;
    requestFingerprint?: string;
  },
): Promise<StoredItemCancellation> {
  const row = await tx.itemCancellationRequest.create({
    data: {
      orderItemId: data.orderItemId,
      employeeId: data.employeeId,
      quantity: data.quantity,
      reason: data.reason,
      requestKey: data.requestKey ?? null,
      requestFingerprint: data.requestFingerprint ?? null,
    },
    select: storedCancellationFields,
  });
  return toStoredItemCancellation(row);
}

export function updateOrderItemCancelledQuantity(
  tx: Transaction,
  orderItemId: number,
  cancelledQuantity: number,
): Promise<OrderItemState> {
  return tx.orderItem.update({
    where: { id: orderItemId },
    data: { cancelledQuantity },
    select: {
      id: true,
      orderId: true,
      menuItemId: true,
      quantity: true,
      preparedQuantity: true,
      cancelledQuantity: true,
      unitPrice: true,
    },
  });
}

export function markOrderCancelled(tx: Transaction, orderId: number) {
  return tx.order.update({
    where: { id: orderId },
    data: { status: "CANCELLED" },
    select: { id: true, updatedAt: true },
  });
}
