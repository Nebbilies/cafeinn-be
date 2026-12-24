import { createHash } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  lockOrderRow,
  readOrderAmountSummary,
  recalculateOrderTotal,
  type RecalculatedOrder,
} from "../orders/orders.public.ts";
import { listConfirmedCollectionsForOrder } from "../payments/payments.public.ts";
import {
  CANCELLATIONS_MANAGE_PERMISSION,
  ITEM_CANCELLATION_ENTITY_TYPE,
  ORDER_ENTITY_TYPE,
} from "./refunds.constants.ts";
import {
  createItemCancellationRequest,
  findItemCancellationByRequestKey,
  findOrderItem,
  lockOrderItemRow,
  markOrderCancelled,
  updateOrderItemCancelledQuantity,
  type OrderItemState,
  type StoredItemCancellation,
} from "./refunds.repository.ts";
import type {
  ItemCancellationInput,
  OrderCancelInput,
} from "./refunds.schema.ts";

function itemCancellationFingerprint(
  orderId: number,
  orderItemId: number,
  input: ItemCancellationInput,
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        orderId,
        orderItemId,
        quantity: input.quantity,
        reason: input.reason,
      }),
    )
    .digest("hex");
}

function isUniqueConflict(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

function presentItem(item: OrderItemState) {
  return {
    id: item.id,
    orderId: item.orderId,
    menuItemId: item.menuItemId,
    quantity: item.quantity,
    preparedQuantity: item.preparedQuantity,
    cancelledQuantity: item.cancelledQuantity,
    remainingQuantity:
      item.quantity - item.preparedQuantity - item.cancelledQuantity,
    unitPrice: item.unitPrice,
    lineTotal: (item.quantity - item.cancelledQuantity) * item.unitPrice,
  };
}

function presentCancellation(cancellation: StoredItemCancellation) {
  return {
    id: cancellation.id,
    orderId: cancellation.orderItemOrderId,
    orderItemId: cancellation.orderItemId,
    employeeId: cancellation.employeeId,
    quantity: cancellation.quantity,
    reason: cancellation.reason,
    createdAt: cancellation.createdAt.toISOString(),
  };
}

function presentItemCancellationResult(
  cancellation: StoredItemCancellation,
  item: OrderItemState,
  order: RecalculatedOrder,
  replayed: boolean,
) {
  return {
    cancellation: presentCancellation(cancellation),
    item: presentItem(item),
    order,
    replayed,
  };
}

/**
 * Replay a committed request key or reject it when the key is already bound to
 * another payload, order, or item.
 */
async function replayItemCancellation(
  tx: Transaction,
  cancellation: StoredItemCancellation,
  input: {
    orderId: number;
    orderItemId: number;
    fingerprint: string;
  },
): Promise<ReturnType<typeof presentItemCancellationResult>> {
  if (
    cancellation.requestFingerprint !== input.fingerprint ||
    cancellation.orderItemOrderId !== input.orderId ||
    cancellation.orderItemId !== input.orderItemId
  ) {
    throw new ApiError(
      409,
      "ITEM_CANCELLATION_REQUEST_CONFLICT",
      "requestKey is already bound to a different item cancellation request.",
    );
  }
  const item = await findOrderItem(tx, input.orderId, input.orderItemId);
  if (item === null) throw new ApiError(404, "ORDER_ITEM_NOT_FOUND");
  const order = await readOrderAmountSummary(tx, input.orderId);
  return presentItemCancellationResult(cancellation, item, order, true);
}

async function persistItemCancellation(
  tx: Transaction,
  actorId: number,
  orderId: number,
  item: OrderItemState,
  input: ItemCancellationInput,
  fingerprint: string,
): Promise<ReturnType<typeof presentItemCancellationResult>> {
  const cancellation = await createItemCancellationRequest(tx, {
    orderItemId: item.id,
    employeeId: actorId,
    quantity: input.quantity,
    reason: input.reason,
    requestKey: input.requestKey,
    requestFingerprint: fingerprint,
  });
  const newCancelledQuantity = item.cancelledQuantity + input.quantity;
  const updatedItem = await updateOrderItemCancelledQuantity(
    tx,
    item.id,
    newCancelledQuantity,
  );
  const recalculated = await recalculateOrderTotal(tx, orderId);
  await audit(tx, {
    action: "ITEM_CANCELLED",
    entityType: ITEM_CANCELLATION_ENTITY_TYPE,
    entityKey: { id: cancellation.id },
    employeeId: actorId,
    details: {
      orderId,
      orderItemId: item.id,
      menuItemId: item.menuItemId,
      cancellationId: cancellation.id,
      quantity: input.quantity,
      reason: input.reason,
      before: {
        cancelledQuantity: item.cancelledQuantity,
        remainingQuantity:
          item.quantity - item.preparedQuantity - item.cancelledQuantity,
      },
      after: {
        cancelledQuantity: newCancelledQuantity,
        remainingQuantity:
          item.quantity - item.preparedQuantity - newCancelledQuantity,
      },
      lineTotal: (item.quantity - newCancelledQuantity) * item.unitPrice,
      orderTotalAmount: recalculated.totalAmount,
    },
  });
  return presentItemCancellationResult(cancellation, updatedItem, recalculated, false);
}

/**
 * Cancel an unserved quantity of one order item. The order row is locked first
 * and the item row next, matching preparation and payment lock order. The
 * original line row is preserved, cancelledQuantity increases, the preparation
 * queue drops the cancelled quantity automatically, and the order total is
 * recomputed through the orders seam.
 */
export function cancelOrderItem(
  token: string,
  orderId: number,
  orderItemId: number,
  input: ItemCancellationInput,
) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, CANCELLATIONS_MANAGE_PERMISSION);
    const order = await lockOrderRow(tx, orderId);
    if (order === null) throw new ApiError(404, "ORDER_NOT_FOUND");
    const fingerprint = itemCancellationFingerprint(orderId, orderItemId, input);
    if (input.requestKey !== undefined) {
      const existing = await findItemCancellationByRequestKey(tx, input.requestKey);
      if (existing !== null) {
        return replayItemCancellation(tx, existing, {
          orderId,
          orderItemId,
          fingerprint,
        });
      }
    }
    if (order.status === "CANCELLED") {
      throw new ApiError(409, "ORDER_CANCELLED");
    }
    const item = await lockOrderItemRow(tx, orderId, orderItemId);
    if (item === null) throw new ApiError(404, "ORDER_ITEM_NOT_FOUND");
    const remainingQuantity =
      item.quantity - item.preparedQuantity - item.cancelledQuantity;
    if (input.quantity > remainingQuantity) {
      throw new ApiError(
        409,
        "ITEM_CANCEL_EXCEEDS_REMAINING",
        "Requested quantity exceeds the item's remaining unserved quantity; prepared portions cannot be cancelled here.",
      );
    }
    try {
      return await persistItemCancellation(
        tx,
        actor.id,
        orderId,
        item,
        input,
        fingerprint,
      );
    } catch (error) {
      if (!isUniqueConflict(error) || input.requestKey === undefined) throw error;
      const existing = await findItemCancellationByRequestKey(tx, input.requestKey);
      if (existing === null) {
        throw new ApiError(
          409,
          "ITEM_CANCELLATION_REQUEST_CONFLICT",
          "requestKey is already bound to a different item cancellation request.",
        );
      }
      return replayItemCancellation(tx, existing, {
        orderId,
        orderItemId,
        fingerprint,
      });
    }
  });
}

/**
 * Cancel an entire order that is still OPEN and has no succeeded collection.
 * The order status changes to CANCELLED and a RECORD_UPDATED audit records the
 * before/after status and reason. Dining tables, room rentals, and cashier
 * shifts are untouched; an explicit table release can run afterwards.
 */
export function cancelOrder(
  token: string,
  orderId: number,
  input: OrderCancelInput,
) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, CANCELLATIONS_MANAGE_PERMISSION);
    const order = await lockOrderRow(tx, orderId);
    if (order === null) throw new ApiError(404, "ORDER_NOT_FOUND");
    if (order.status === "CANCELLED") {
      throw new ApiError(409, "ORDER_CANCELLED");
    }
    const collections = await listConfirmedCollectionsForOrder(tx, orderId);
    if (collections.length > 0) {
      throw new ApiError(
        409,
        "ORDER_HAS_COLLECTIONS",
        "Orders with successful collections must be handled through refund requests.",
      );
    }
    if (order.status !== "OPEN") {
      throw new ApiError(409, "ORDER_NOT_OPEN");
    }
    const updated = await markOrderCancelled(tx, orderId);
    await audit(tx, {
      action: "RECORD_UPDATED",
      entityType: ORDER_ENTITY_TYPE,
      entityKey: { id: orderId },
      employeeId: actor.id,
      details: {
        orderId,
        reason: input.reason,
        before: { status: order.status },
        after: { status: "CANCELLED" },
      },
    });
    return {
      orderId,
      status: "CANCELLED" as const,
      reason: input.reason,
      cancelledAt: updated.updatedAt.toISOString(),
    };
  });
}
