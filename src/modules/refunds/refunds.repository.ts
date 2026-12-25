import type { Prisma } from "../../generated/prisma/client.ts";
import type { RefundStatus } from "../../generated/prisma/enums.ts";
import { pageOffset } from "../../common/pagination.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { RefundListQuery, ReturnedItem } from "./refunds.schema.ts";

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

function toOrderItemState(row: LockedOrderItemRow): OrderItemState {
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
  return row === undefined ? null : toOrderItemState(row);
}

/**
 * Lock every order item of one order in ascending ID order; callers already
 * hold the order row lock, preserving the order -> order_items lock order.
 */
export async function lockOrderItemsForOrder(
  tx: Transaction,
  orderId: number,
): Promise<OrderItemState[]> {
  const rows = await tx.$queryRaw<LockedOrderItemRow[]>`
    SELECT id,
           order_id AS orderId,
           menu_item_id AS menuItemId,
           quantity,
           prepared_quantity AS preparedQuantity,
           cancelled_quantity AS cancelledQuantity,
           unit_price AS unitPrice
    FROM order_items
    WHERE order_id = ${orderId}
    ORDER BY id ASC
    FOR UPDATE`;
  return rows.map(toOrderItemState);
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

const refundRequestDetailSelect = {
  id: true,
  allocationId: true,
  amount: true,
  reason: true,
  status: true,
  requestedById: true,
  requestKey: true,
  requestFingerprint: true,
  returnedItems: true,
  reviewerId: true,
  approvalBasis: true,
  approvedAt: true,
  refundTransactionId: true,
  createdAt: true,
  updatedAt: true,
  requestedBy: { select: { id: true, fullName: true } },
  reviewer: { select: { id: true, fullName: true } },
  allocation: {
    select: {
      id: true,
      amount: true,
      orderId: true,
      eventSurchargeId: true,
      roomRentalId: true,
      eventSurcharge: { select: { orderId: true } },
      roomRental: { select: { roomChargeOrderId: true } },
      transaction: {
        select: {
          id: true,
          method: true,
          kind: true,
          status: true,
          amount: true,
          bankReference: true,
          createdAt: true,
        },
      },
    },
  },
} as const;

export type RefundRequestDetailRow = Prisma.RefundRequestGetPayload<{
  select: typeof refundRequestDetailSelect;
}>;

const createdRefundSummarySelect = {
  id: true,
  allocationId: true,
  amount: true,
  reason: true,
  status: true,
  requestedById: true,
  returnedItems: true,
  createdAt: true,
} as const;

export type CreatedRefundSummaryRow = Prisma.RefundRequestGetPayload<{
  select: typeof createdRefundSummarySelect;
}>;

export function findOrderItemsByIds(
  tx: Transaction,
  orderId: number,
  orderItemIds: readonly number[],
) {
  if (orderItemIds.length === 0) return Promise.resolve([]);
  return tx.orderItem.findMany({
    where: { orderId, id: { in: [...new Set(orderItemIds)] } },
    select: { id: true, quantity: true, cancelledQuantity: true },
  });
}

/** Read the immutable sale quantities from the order's original settlement. */
export function findOrderSettlement(tx: Transaction, orderId: number) {
  return tx.auditLog.findFirst({
    where: {
      OR: [
        { action: "PAYMENT_CONFIRMED", entityType: "PaymentTransaction" },
        { action: "ITEM_CANCELLED", entityType: "ItemCancellationRequest" },
        { action: "RECORD_UPDATED", entityType: "ChargeAdjustmentRequest" },
      ],
      details: { path: "$.fullyPaidOrderIds", array_contains: orderId },
    },
    orderBy: { id: "asc" },
    select: { details: true },
  });
}

/**
 * Read `returnedItems` payloads from every non-rejected refund request across
 * all `ORDER_ITEMS` allocations of one order. Callers hold the order lock.
 */
export async function findActiveOrderRefundReturnedItems(
  tx: Transaction,
  orderId: number,
): Promise<unknown[]> {
  const rows = await tx.refundRequest.findMany({
    where: {
      status: { in: ["PENDING_APPROVAL", "APPROVED", "FAILED", "COMPLETED"] },
      allocation: { orderId },
    },
    select: { returnedItems: true },
  });
  return rows.map((row) => row.returnedItems);
}

export function findRefundRequestByRequestKey(
  tx: Transaction,
  requestKey: string,
): Promise<RefundRequestDetailRow | null> {
  return tx.refundRequest.findUnique({
    where: { requestKey },
    select: refundRequestDetailSelect,
  });
}

export function findRefundRequestDetailById(
  tx: Transaction,
  id: number,
): Promise<RefundRequestDetailRow | null> {
  return tx.refundRequest.findUnique({
    where: { id },
    select: refundRequestDetailSelect,
  });
}

export function findRefundRequestExecutionMeta(
  tx: Transaction,
  id: number,
) {
  return tx.refundRequest.findUnique({
    where: { id },
    select: {
      id: true,
      allocationId: true,
      status: true,
      refundTransactionId: true,
    },
  });
}

export function findRefundRequestsByKeyPrefix(
  tx: Transaction,
  prefix: string,
): Promise<CreatedRefundSummaryRow[]> {
  return tx.refundRequest.findMany({
    where: { requestKey: { startsWith: prefix } },
    orderBy: { id: "asc" },
    select: createdRefundSummarySelect,
  });
}

function buildRefundListWhere(
  query: RefundListQuery,
): Prisma.RefundRequestWhereInput {
  const where: Prisma.RefundRequestWhereInput = {};
  if (query.status !== undefined) where.status = query.status;
  if (query.allocationId !== undefined) where.allocationId = query.allocationId;
  const allocationFilters: Prisma.PaymentAllocationWhereInput[] = [];
  if (query.sourceKind === "ORDER_ITEMS") {
    allocationFilters.push({ orderId: { not: null } });
  } else if (query.sourceKind === "EVENT_SURCHARGE") {
    allocationFilters.push({ eventSurchargeId: { not: null } });
  } else if (query.sourceKind === "ROOM_RENTAL") {
    allocationFilters.push({ roomRentalId: { not: null } });
  }
  if (query.orderId !== undefined) {
    allocationFilters.push({
      OR: [
        { orderId: query.orderId },
        { eventSurcharge: { orderId: query.orderId } },
        { roomRental: { roomChargeOrderId: query.orderId } },
      ],
    });
  }
  if (allocationFilters.length > 0) {
    where.allocation =
      allocationFilters.length === 1
        ? allocationFilters[0]
        : { AND: allocationFilters };
  }
  return where;
}

export async function findRefundRequestsPage(
  tx: Transaction,
  query: RefundListQuery,
): Promise<{ rows: RefundRequestDetailRow[]; count: number }> {
  const where = buildRefundListWhere(query);
  const count = await tx.refundRequest.count({ where });
  const rows = await tx.refundRequest.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: pageOffset(query),
    take: query.pageSize,
    select: refundRequestDetailSelect,
  });
  return { rows, count };
}

export function createRefundRequest(
  tx: Transaction,
  data: {
    allocationId: number;
    amount: number;
    reason: string;
    requestedById: number;
    requestKey?: string;
    requestFingerprint: string;
    returnedItems: ReturnedItem[] | null;
  },
): Promise<RefundRequestDetailRow> {
  return tx.refundRequest.create({
    data: {
      allocationId: data.allocationId,
      amount: data.amount,
      reason: data.reason,
      status: "PENDING_APPROVAL",
      requestedById: data.requestedById,
      requestKey: data.requestKey ?? null,
      requestFingerprint: data.requestFingerprint,
      ...(data.returnedItems === null ? {} : { returnedItems: data.returnedItems }),
    },
    select: refundRequestDetailSelect,
  });
}

export function recordRefundDecision(
  tx: Transaction,
  id: number,
  data: {
    status: Extract<RefundStatus, "APPROVED" | "REJECTED">;
    reviewerId: number;
    approvalBasis: string;
    approvedAt: Date;
  },
): Promise<RefundRequestDetailRow> {
  return tx.refundRequest.update({
    where: { id },
    data: {
      status: data.status,
      reviewerId: data.reviewerId,
      approvalBasis: data.approvalBasis,
      approvedAt: data.approvedAt,
    },
    select: refundRequestDetailSelect,
  });
}

export function markRefundRequestStatus(
  tx: Transaction,
  id: number,
  status: Extract<RefundStatus, "COMPLETED" | "FAILED">,
): Promise<RefundRequestDetailRow> {
  return tx.refundRequest.update({
    where: { id },
    data: { status },
    select: refundRequestDetailSelect,
  });
}
