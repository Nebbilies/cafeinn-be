import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { MAX_UNSIGNED_INT } from "../../common/constants/database-limits.constants.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { OrderStatus } from "../../generated/prisma/enums.ts";
import {
  attachRoomChargeOrder,
  lockRentalWithChain,
} from "../rentals/rentals.public.ts";
import { requireOpenShift } from "../shifts/shifts.public.ts";
import { ORDER_ENTITY_TYPE } from "./orders.constants.ts";
import {
  createRoomChargeOrder,
  findOpenOrderForRentalChain,
  findOrderCollectedAllocations,
  findOrdersForRentalChain,
  lockOrderRow,
  readOrderAmountSources,
  updateOrderTotal,
} from "./orders.repository.ts";
import {
  summarizeOrderAmounts,
  type OrderAmountSummary,
} from "./orders.summary.ts";

export { formatOrderCode } from "../../common/utils/order-code.ts";
export { lockOrderRow, lockOrderRows } from "./orders.repository.ts";
export {
  summarizeOrderAmounts,
  type OrderAllocation,
  type OrderAmountSources,
  type OrderAmountSummary,
} from "./orders.summary.ts";

export type RecalculatedOrder = OrderAmountSummary & {
  orderId: number;
  status: OrderStatus;
};

/** Reject totals that exceed MySQL's `UNSIGNED INT` `orders.total_amount` ceiling. */
export function assertOrderTotalWithinLimit(totalAmount: number): void {
  if (totalAmount > MAX_UNSIGNED_INT) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      "Order total exceeds the maximum supported amount.",
    );
  }
}

/** Breakdown of an order the caller already locked; writes the new total. */
async function recalculateLockedOrder(
  tx: Transaction,
  orderId: number,
  status: OrderStatus,
): Promise<RecalculatedOrder> {
  const sources = await readOrderAmountSources(tx, orderId);
  if (sources === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  const summary = summarizeOrderAmounts(sources);
  assertOrderTotalWithinLimit(summary.totalAmount);
  await updateOrderTotal(tx, orderId, summary.totalAmount);
  return { orderId, status, ...summary };
}

/**
 * Persist the authoritative three-source total of one order inside the caller's
 * transaction and return its breakdown. Locks the order row, so concurrent line
 * writes and this recalculation stay serialized; callers that already hold that
 * lock simply reuse it.
 */
export async function recalculateOrderTotal(
  tx: Transaction,
  orderId: number,
): Promise<RecalculatedOrder> {
  const order = await lockOrderRow(tx, orderId);
  if (order === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  return recalculateLockedOrder(tx, orderId, order.status);
}

/** Read one order's totals without rewriting them, for replay responses. */
export async function readOrderAmountSummary(
  tx: Transaction,
  orderId: number,
): Promise<RecalculatedOrder> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: { status: true },
  });
  if (order === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  const sources = await readOrderAmountSources(tx, orderId);
  if (sources === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  return { orderId, status: order.status, ...summarizeOrderAmounts(sources) };
}

/**
 * Mark one locked order `PAID` once nothing remains due. A concurrently closed
 * order is left untouched, so the caller can report whether the transition ran.
 */
export async function markOrderPaid(
  tx: Transaction,
  orderId: number,
): Promise<boolean> {
  const result = await tx.order.updateMany({
    where: { id: orderId, status: "OPEN" },
    data: { status: "PAID" },
  });
  return result.count === 1;
}

/** Totals of a closed order without rewriting collected history. */
async function readClosedOrderTotals(
  tx: Transaction,
  orderId: number,
  status: OrderStatus,
): Promise<RecalculatedOrder> {
  const sources = await readOrderAmountSources(tx, orderId);
  if (sources === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  return { orderId, status, ...summarizeOrderAmounts(sources) };
}

/** Reuse the order that already owns this rental's charge, recalculating only while it is open. */
async function reuseRentalChargeOrder(
  tx: Transaction,
  orderId: number,
): Promise<RecalculatedOrder> {
  const order = await lockOrderRow(tx, orderId);
  if (order === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  if (order.status === "OPEN") {
    return recalculateLockedOrder(tx, order.id, order.status);
  }
  return readClosedOrderTotals(tx, order.id, order.status);
}

/** Attach the rental to a still-open chain order, or report that it was paid concurrently. */
async function attachOpenChainOrder(
  tx: Transaction,
  rentalId: number,
  orderId: number,
): Promise<RecalculatedOrder | null> {
  const order = await lockOrderRow(tx, orderId);
  if (order?.status !== "OPEN") return null;
  await attachRoomChargeOrder(tx, rentalId, order.id);
  return recalculateLockedOrder(tx, order.id, order.status);
}

export type RentalChainOrderSummary = OrderAmountSummary & {
  id: number;
  status: OrderStatus;
  items: {
    quantity: number;
    preparedQuantity: number;
    cancelledQuantity: number;
  }[];
};

/**
 * Authoritative order summaries and item preparation counts for every order
 * serving a rental transfer chain, ordered oldest first.
 */
export async function readRentalChainOrders(
  tx: Transaction,
  rentalIds: readonly number[],
): Promise<RentalChainOrderSummary[]> {
  const orders = await findOrdersForRentalChain(tx, rentalIds);
  const summaries: RentalChainOrderSummary[] = [];
  for (const order of orders) {
    // Sequential reads share one interactive Prisma transaction connection.
    const paymentAllocations = await findOrderCollectedAllocations(tx, order.id); // NOSONAR
    const summary = summarizeOrderAmounts({
      orderItems: order.orderItems,
      eventSurcharges: order.eventSurcharges,
      roomRentals: order.roomRentals,
      paymentAllocations,
    });
    summaries.push({
      id: order.id,
      status: order.status,
      ...summary,
      items: order.orderItems.map((item) => ({
        quantity: item.quantity,
        preparedQuantity: item.preparedQuantity,
        cancelledQuantity: item.cancelledQuantity,
      })),
    });
  }
  return summaries;
}

export type OpenRoomChargeOrderInput = {
  rentalId: number;
  /** Optional: when omitted, an open cashier shift is required only if a new order must be created. */
  createdInShiftId?: number;
  createdByEmployeeId: number;
};

/**
 * Open or reuse the order that owns a rental's room charge inside the caller's
 * transaction. Locks the rental chain row first and then the candidate order,
 * the same order used by order entry, so concurrent checkouts cannot create two
 * charge orders for one stay.
 *
 * Reuses an open order already serving the chain, opens a room-only `OPEN` order
 * when none exists, and leaves a collected charge order untouched. Reusing an
 * existing open order succeeds even across a shift boundary; creating a new
 * order requires either `createdInShiftId` or an open cashier shift
 * (`409 SHIFT_NOT_OPEN`).
 */
export async function openOrReuseRoomChargeOrder(
  tx: Transaction,
  input: OpenRoomChargeOrderInput,
): Promise<RecalculatedOrder> {
  const { rental, chainIds, currentId } = await lockRentalWithChain(
    tx,
    input.rentalId,
  );
  if (rental.roomChargeOrderId !== null) {
    return reuseRentalChargeOrder(tx, rental.roomChargeOrderId);
  }

  const openOrder = await findOpenOrderForRentalChain(tx, chainIds);
  if (openOrder !== null) {
    const reused = await attachOpenChainOrder(tx, rental.id, openOrder.id);
    if (reused !== null) return reused;
  }

  const createdInShiftId =
    input.createdInShiftId ?? (await requireOpenShift(tx)).id;
  const created = await createRoomChargeOrder(tx, {
    createdInShiftId,
    roomRentalId: currentId,
  });
  await attachRoomChargeOrder(tx, rental.id, created.id);
  await audit(tx, {
    action: "ORDER_CREATED",
    entityType: ORDER_ENTITY_TYPE,
    entityKey: { id: created.id },
    employeeId: input.createdByEmployeeId,
    details: {
      orderId: created.id,
      serviceType: "STUDY_ROOM",
      roomRentalId: currentId,
      createdInShiftId,
    },
  });
  return recalculateLockedOrder(tx, created.id, "OPEN");
}
