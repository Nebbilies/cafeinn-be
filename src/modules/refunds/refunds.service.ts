import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { hashFingerprint } from "../../common/utils/fingerprint.ts";
import { isUniqueConflict } from "../../common/utils/prisma-errors.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  lockOrderRow,
  markOrderPaid,
  readOrderAmountSummary,
  recalculateOrderTotal,
  type RecalculatedOrder,
} from "../orders/orders.public.ts";
import {
  listConfirmedCollectionsForOrder,
  listOrderItemCollectionLockMeta,
  lockOrderItemRefundBalances,
  readOrderPaymentDueSummary,
  readSettledPaidItems,
  type LockedOrderItemRefundBalances,
  type RefundBalanceBreakdown,
} from "../payments/payments.public.ts";
import {
  AUTO_REFUND_KEY_PREFIX,
  CANCELLATIONS_MANAGE_PERMISSION,
  ITEM_CANCELLATION_ENTITY_TYPE,
  MAX_CANCEL_LOCK_ATTEMPTS,
  ORDER_ENTITY_TYPE,
  REFUND_REQUEST_ENTITY_TYPE,
} from "./refunds.constants.ts";
import {
  createItemCancellationRequest,
  createRefundRequest,
  findItemCancellationByRequestKey,
  findOrderItem,
  findRefundRequestsByKeyPrefix,
  lockOrderItemRow,
  lockOrderItemsForOrder,
  markOrderCancelled,
  updateOrderItemCancelledQuantity,
  type OrderItemState,
  type StoredItemCancellation,
} from "./refunds.repository.ts";
import {
  presentCreatedRefundSummary,
  sumClaimedReturnedQuantities,
} from "./refunds.requests.service.ts";
import type {
  CreatedRefundSummaryDto,
  ItemCancellationInput,
  OrderCancelInput,
  ReturnedItem,
} from "./refunds.schema.ts";

const COLLECTION_RETRY_SENTINEL = Symbol("refund-collection-changed");

function autoRefundKeyPrefix(cancellationId: number): string {
  return `${AUTO_REFUND_KEY_PREFIX}${cancellationId}:`;
}

function autoRefundRequestKey(cancellationId: number, allocationId: number): string {
  return `${autoRefundKeyPrefix(cancellationId)}${allocationId}`;
}

function itemCancellationFingerprint(
  orderId: number,
  orderItemId: number,
  input: ItemCancellationInput,
): string {
  return hashFingerprint({
    orderId,
    orderItemId,
    quantity: input.quantity,
    reason: input.reason,
  });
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
  refundRequests: CreatedRefundSummaryDto[],
  replayed: boolean,
) {
  return {
    cancellation: presentCancellation(cancellation),
    item: presentItem(item),
    order,
    refundRequests,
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
  const autoRefunds = await findRefundRequestsByKeyPrefix(
    tx,
    autoRefundKeyPrefix(cancellation.id),
  );
  return presentItemCancellationResult(
    cancellation,
    item,
    order,
    autoRefunds.map(presentCreatedRefundSummary),
    true,
  );
}

/**
 * Allocate attributable over-collection oldest-first across locked refundable
 * `ORDER_ITEMS` allocations. Include returned units once, on the first
 * request, when the cancellation changes an already settled sale.
 */
async function createExcessRefundRequests(
  tx: Transaction,
  params: {
    actorId: number;
    cancellationId: number;
    orderId: number;
    orderItemId: number;
    itemQuantity: number;
    maxReturnedQuantity: number;
    reason: string;
    excess: number;
    balances: readonly RefundBalanceBreakdown[];
  },
): Promise<CreatedRefundSummaryDto[]> {
  if (params.excess <= 0) return [];
  const alreadyReturned = params.maxReturnedQuantity > 0
    ? (await sumClaimedReturnedQuantities(tx, params.orderId)).get(params.orderItemId) ?? 0
    : 0;
  const returnableQuantity = Math.min(
    params.maxReturnedQuantity,
    Math.max(0, params.itemQuantity - alreadyReturned),
  );
  const created: CreatedRefundSummaryDto[] = [];
  let remaining = params.excess;
  for (const balance of params.balances) {
    if (remaining <= 0) break;
    if (!balance.isRefundableCollection || balance.refundableAmount <= 0) {
      continue;
    }
    const chunk = Math.min(remaining, balance.refundableAmount);
    const returnedItems: ReturnedItem[] =
      created.length === 0 && returnableQuantity > 0
        ? [{ orderItemId: params.orderItemId, quantity: returnableQuantity }]
        : [];
    const requestFingerprint = hashFingerprint({
      source: "ITEM_CANCELLATION",
      cancellationId: params.cancellationId,
      allocationId: balance.allocationId,
      amount: chunk,
      reason: params.reason,
      returnedItems,
    });
    // Sequential writes share one interactive Prisma transaction connection.
    const refund = await createRefundRequest(tx, { // NOSONAR
      allocationId: balance.allocationId,
      amount: chunk,
      reason: params.reason,
      requestedById: params.actorId,
      requestKey: autoRefundRequestKey(
        params.cancellationId,
        balance.allocationId,
      ),
      requestFingerprint,
      returnedItems,
    });
    await audit(tx, { // NOSONAR
      action: "REFUND_REQUESTED",
      entityType: REFUND_REQUEST_ENTITY_TYPE,
      entityKey: { id: refund.id },
      employeeId: params.actorId,
      details: {
        refundRequestId: refund.id,
        allocationId: refund.allocationId,
        transactionId: balance.transactionId,
        sourceKind: balance.sourceKind,
        amount: refund.amount,
        reason: refund.reason,
        requestedById: params.actorId,
        returnedItems,
        status: "PENDING_APPROVAL",
        source: "ITEM_CANCELLATION",
        cancellationId: params.cancellationId,
        orderId: params.orderId,
        orderItemId: params.orderItemId,
      },
    });
    created.push(presentCreatedRefundSummary(refund));
    remaining -= chunk;
  }
  return created;
}

async function persistItemCancellation(
  tx: Transaction,
  actorId: number,
  locked: Extract<LockedOrderItemRefundBalances, { status: "locked" }>,
  item: OrderItemState,
  input: ItemCancellationInput,
  fingerprint: string,
): Promise<ReturnType<typeof presentItemCancellationResult>> {
  const { order: { id: orderId, status: priorStatus }, balances: itemBalances } = locked;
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
  let orderSummary = recalculated;
  let settledHere = false;
  if (recalculated.status === "OPEN") {
    const dueSummary = await readOrderPaymentDueSummary(tx, orderId);
    if (
      dueSummary !== null &&
      dueSummary.paidAmount > 0 &&
      dueSummary.allSourcesSettled &&
      (await markOrderPaid(tx, orderId))
    ) {
      orderSummary = { ...recalculated, status: "PAID" };
      settledHere = true;
    }
  }
  const settlementEvidence = settledHere
    ? {
        fullyPaidOrderIds: [orderId],
        paidItems: await readSettledPaidItems(tx, orderId),
      }
    : {};
  const cancelledValue = input.quantity * item.unitPrice;
  const netItemCollected = itemBalances.reduce(
    (total, balance) => total + balance.refundableAmount,
    0,
  );
  const excess = Math.min(
    cancelledValue,
    Math.max(0, netItemCollected - recalculated.itemsAmount),
  );
  const refundRequests = await createExcessRefundRequests(tx, {
    actorId,
    cancellationId: cancellation.id,
    orderId,
    orderItemId: item.id,
    itemQuantity: item.quantity,
    // Settlement records the units remaining after pre-settlement cancellations.
    maxReturnedQuantity: priorStatus === "PAID" ? input.quantity : 0,
    reason: input.reason,
    excess,
    balances: itemBalances,
  });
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
      refundRequestIds: refundRequests.map((refund) => refund.id),
      ...settlementEvidence,
    },
  });
  return presentItemCancellationResult(
    cancellation,
    updatedItem,
    orderSummary,
    refundRequests,
    false,
  );
}

async function tryReplayItemCancellation(
  tx: Transaction,
  requestKey: string | undefined,
  input: {
    orderId: number;
    orderItemId: number;
    fingerprint: string;
  },
): Promise<ReturnType<typeof presentItemCancellationResult> | null> {
  if (requestKey === undefined) return null;
  const existing = await findItemCancellationByRequestKey(tx, requestKey);
  if (existing === null) return null;
  return replayItemCancellation(tx, existing, input);
}

function runItemCancellationTransaction(
  token: string,
  orderId: number,
  orderItemId: number,
  input: ItemCancellationInput,
): Promise<
  | ReturnType<typeof presentItemCancellationResult>
  | typeof COLLECTION_RETRY_SENTINEL
> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, CANCELLATIONS_MANAGE_PERMISSION);
    const fingerprint = itemCancellationFingerprint(orderId, orderItemId, input);
    const replayInput = { orderId, orderItemId, fingerprint };
    const earlyReplay = await tryReplayItemCancellation(
      tx,
      input.requestKey,
      replayInput,
    );
    if (earlyReplay !== null) return earlyReplay;
    const candidateMeta = await listOrderItemCollectionLockMeta(tx, orderId);
    const locked = await lockOrderItemRefundBalances(tx, orderId, candidateMeta);
    if (locked.status === "changed") return COLLECTION_RETRY_SENTINEL;
    if (locked.status === "order_not_found") {
      throw new ApiError(404, "ORDER_NOT_FOUND");
    }
    const lockedReplay = await tryReplayItemCancellation(
      tx,
      input.requestKey,
      replayInput,
    );
    if (lockedReplay !== null) return lockedReplay;
    if (locked.order.status === "CANCELLED") {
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
        locked,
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

async function cancelOrderItemAttempt(
  attempt: number,
  token: string,
  orderId: number,
  orderItemId: number,
  input: ItemCancellationInput,
): Promise<ReturnType<typeof presentItemCancellationResult>> {
  const result = await runItemCancellationTransaction(
    token,
    orderId,
    orderItemId,
    input,
  );
  if (result !== COLLECTION_RETRY_SENTINEL) return result;
  if (attempt + 1 >= MAX_CANCEL_LOCK_ATTEMPTS) {
    throw new ApiError(
      409,
      "REFUND_BALANCE_CHANGED",
      "Order collections changed concurrently; retry the item cancellation.",
    );
  }
  return cancelOrderItemAttempt(
    attempt + 1,
    token,
    orderId,
    orderItemId,
    input,
  );
}

/**
 * Cancel an unserved quantity of one order item. Locks follow the global
 * deadlock-free order (`transaction -> order -> allocation -> order_item`).
 * When succeeded `ORDER_ITEMS` collections exceed the post-cancellation items
 * amount, `PENDING_APPROVAL` refund requests are created oldest-first up to
 * the cancelled line value without altering the original collection ledger.
 */
export function cancelOrderItem(
  token: string,
  orderId: number,
  orderItemId: number,
  input: ItemCancellationInput,
) {
  return cancelOrderItemAttempt(0, token, orderId, orderItemId, input);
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
    const summary = await readOrderAmountSummary(tx, orderId);
    if (summary.surchargeAmount > 0 || summary.roomCharge > 0) {
      throw new ApiError(
        409,
        "ORDER_HAS_NON_ITEM_CHARGES",
        "Orders with attached surcharge or room charges must be adjusted through their own flows.",
      );
    }
    const items = await lockOrderItemsForOrder(tx, orderId);
    if (items.some((item) => item.preparedQuantity > 0)) {
      throw new ApiError(
        409,
        "ORDER_HAS_PREPARED_ITEMS",
        "Orders with prepared items cannot be cancelled as a whole order.",
      );
    }
    for (const item of items) {
      const remainingQuantity = item.quantity - item.cancelledQuantity;
      if (remainingQuantity <= 0) continue;
      await updateOrderItemCancelledQuantity(tx, item.id, item.quantity); // NOSONAR: sequential writes share one Prisma transaction connection.
      await createItemCancellationRequest(tx, { // NOSONAR: sequential writes share one Prisma transaction connection.
        orderItemId: item.id,
        employeeId: actor.id,
        quantity: remainingQuantity,
        reason: input.reason,
      });
    }
    await recalculateOrderTotal(tx, orderId);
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
