import { ApiError } from "../../common/api-error.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import { readRentalChainIds } from "../rentals/rentals.public.ts";
import { ORDERS_MANAGE_PERMISSION } from "./orders.constants.ts";
import { presentOrder } from "./orders.presenter.ts";
import {
  findOpenOrderForDiningTable,
  findOpenOrderForRentalChain,
  findOrderDetail,
} from "./orders.repository.ts";
import type { OpenOrderQuery } from "./orders.schema.ts";

/**
 * The order currently serving a dining table or a rental chain, or null when the
 * context has none. A rental lookup follows the transfer chain through the
 * rentals seam, so the order that owns an earlier stay still matches after a
 * move, and `orders` never reads `room_rentals` itself.
 */
async function findOpenContextOrderId(
  tx: Transaction,
  query: OpenOrderQuery,
): Promise<number | null> {
  if (query.tableId !== undefined) {
    const order = await findOpenOrderForDiningTable(tx, query.tableId);
    return order?.id ?? null;
  }
  if (query.rentalId === undefined) return null;
  const chainIds = await readRentalChainIds(tx, query.rentalId);
  const order = await findOpenOrderForRentalChain(tx, chainIds);
  return order?.id ?? null;
}

/** One order with its three-source breakdown, read from a single snapshot. */
export function readOrderDetail(token: string, orderId: number) {
  return transaction(async (tx) => {
    await authorize(tx, token, ORDERS_MANAGE_PERMISSION);
    const record = await findOrderDetail(tx, orderId);
    if (record === null) throw new ApiError(404, "ORDER_NOT_FOUND");
    return presentOrder(record);
  }, "RepeatableRead");
}

/**
 * The open order currently serving a dining table or study-room rental chain.
 * A context whose orders are all paid or cancelled answers `{ order: null }`
 * instead of failing, so callers can start a fresh order.
 */
export function readOpenOrder(token: string, query: OpenOrderQuery) {
  return transaction(async (tx) => {
    await authorize(tx, token, ORDERS_MANAGE_PERMISSION);
    const orderId = await findOpenContextOrderId(tx, query);
    if (orderId === null) return { order: null };
    const record = await findOrderDetail(tx, orderId);
    return { order: record === null ? null : presentOrder(record) };
  }, "RepeatableRead");
}
