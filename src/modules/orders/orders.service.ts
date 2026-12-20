import { createHash } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import type { OrderServiceType, OrderStatus } from "../../generated/prisma/enums.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import { authorize } from "../auth/auth.service.ts";
import { resolveOrderMenuItems } from "../menu/menu.public.ts";
import {
  lockActiveRental,
  readRentalChainIds,
} from "../rentals/rentals.public.ts";
import { requireOpenShift } from "../shifts/shifts.public.ts";
import {
  assertTableServiceable,
  lockTableContext,
  occupyTable,
} from "../tables/tables.public.ts";
import {
  ORDER_ENTITY_TYPE,
  ORDER_ENTRY_SCOPE,
  ORDER_ITEM_ADD_SCOPE,
  ORDERS_MANAGE_PERMISSION,
} from "./orders.constants.ts";
import { presentOrder } from "./orders.presenter.ts";
import { assertOrderTotalWithinLimit } from "./orders.public.ts";
import {
  attachOrderEntryKeyOrder,
  createDiningTableOrder,
  createOrderEntryKey,
  createOrderItems,
  createRoomChargeOrder,
  createTakeawayOrder,
  findOpenOrderForDiningTable,
  findOpenOrderForRentalChain,
  findOrderDetail,
  findOrderEntryKey,
  findOrderItemSnapshots,
  findOrderRentalId,
  lockOrderRow,
  updateOrderTotal,
  type OrderItemSnapshot,
} from "./orders.repository.ts";
import type {
  DineInOrderEntry,
  OpenOrderQuery,
  OrderEntryInput,
  OrderItemsInput,
  OrderLineInput,
  StudyRoomOrderEntry,
  TakeawayOrderEntry,
} from "./orders.schema.ts";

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

/** The service-context fields that participate in an order-entry fingerprint. */
function entryContextPayload(input: OrderEntryInput): Record<string, number> {
  if (input.serviceType === "DINE_IN") {
    return { diningTableId: input.diningTableId };
  }
  if (input.serviceType === "STUDY_ROOM") {
    return { roomRentalId: input.roomRentalId };
  }
  return {};
}

/**
 * Stable request fingerprint: fixed key order, normalized optional notes, and
 * no request key, so the same payload always hashes identically and a different
 * payload always differs.
 */
function requestFingerprint(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

/** One requested line as fingerprinted: absent and null notes mean the same line. */
function linesPayload(lines: readonly OrderLineInput[]) {
  return lines.map((line) => ({
    menuItemId: line.menuItemId,
    quantity: line.quantity,
    notes: line.notes ?? null,
  }));
}

function orderEntryFingerprint(input: OrderEntryInput): string {
  return requestFingerprint({
    serviceType: input.serviceType,
    context: entryContextPayload(input),
    lines: linesPayload(input.lines),
  });
}

/**
 * An add-on round belongs to exactly one order, so that order is part of the
 * fingerprint and the same lines sent to another order are a different request.
 */
function orderItemsFingerprint(
  orderId: number,
  lines: readonly OrderLineInput[],
): string {
  return requestFingerprint({ orderId, lines: linesPayload(lines) });
}

function isUniqueEntryConflict(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

type OrderRequestKey = { scope: string; requestId: string; fingerprint: string };
type OrderReplay = { replayOrderId: number };

/** Match a committed request key or reject a key bound to a different payload. */
async function findCommittedReplay(
  tx: Transaction,
  key: OrderRequestKey | undefined,
): Promise<OrderReplay | null> {
  if (key === undefined) return null;
  const existing = await findOrderEntryKey(tx, key.scope, key.requestId);
  if (existing === null) return null;
  if (existing.orderId === null || existing.requestFingerprint !== key.fingerprint) {
    throw new ApiError(409, "ORDER_REQUEST_CONFLICT");
  }
  return { replayOrderId: existing.orderId };
}

function isShiftNotOpen(error: unknown) {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    error.code === "SHIFT_NOT_OPEN"
  );
}

/**
 * Require an open shift, but let a request key committed just as the shift
 * closed still replay or report its fingerprint conflict instead of failing as
 * SHIFT_NOT_OPEN.
 */
async function requireOpenShiftOrCommittedReplay(
  tx: Transaction,
  key: OrderRequestKey | undefined,
): Promise<{ shiftId: number } | OrderReplay> {
  try {
    const shift = await requireOpenShift(tx);
    return { shiftId: shift.id };
  } catch (error) {
    if (!isShiftNotOpen(error)) throw error;
    const replay = await findCommittedReplay(tx, key);
    if (replay === null) throw error;
    return replay;
  }
}

function unitPriceFor(
  priceByItemId: ReadonlyMap<number, number>,
  menuItemId: number,
) {
  const unitPrice = priceByItemId.get(menuItemId);
  if (unitPrice === undefined) {
    throw new ApiError(409, "MENU_ITEM_UNAVAILABLE");
  }
  return unitPrice;
}

function auditedLines(lines: readonly OrderItemSnapshot[]) {
  return lines.map((line) => ({
    id: line.id,
    menuItemId: line.menuItemId,
    quantity: line.quantity,
    preparedQuantity: line.preparedQuantity,
    cancelledQuantity: line.cancelledQuantity,
    unitPrice: line.unitPrice,
    notes: line.notes,
  }));
}

/** Current menu price of every requested line, locked and validated through the menu seam. */
async function resolveEntryPrices(
  tx: Transaction,
  lines: readonly OrderLineInput[],
) {
  const prices = await resolveOrderMenuItems(
    tx,
    lines.map((line) => line.menuItemId),
  );
  return new Map(
    prices.map(({ menuItemId, unitPrice }) => [menuItemId, unitPrice]),
  );
}

/**
 * Claim the client request key before the context write. The unique
 * `(scope, request_key)` row is what serializes identical submissions, so a
 * concurrent double submit resolves on the database key instead of on a shift or
 * table lock.
 */
function claimEntryKey(
  tx: Transaction,
  requestId: string | undefined,
  fingerprint: string,
) {
  if (requestId === undefined) return null;
  return createOrderEntryKey(tx, {
    scope: ORDER_ENTRY_SCOPE,
    requestKey: requestId,
    requestFingerprint: fingerprint,
  });
}

/** Details of a created order name the service context that owns it. */
type OrderCreationContext = {
  serviceType: OrderServiceType;
  createdInShiftId: number;
  diningTableId?: number;
  roomRentalId?: number;
};

function recordOrderCreated(
  tx: Transaction,
  employeeId: number,
  orderId: number,
  context: OrderCreationContext,
) {
  return audit(tx, {
    action: "ORDER_CREATED",
    entityType: ORDER_ENTITY_TYPE,
    entityKey: { id: orderId },
    employeeId,
    details: { orderId, ...context },
  });
}

/**
 * Load one locked order once, verify its recomputed three-source total fits
 * `UNSIGNED INT`, persist `orders.total_amount`, and return the presented DTO.
 */
async function persistAndPresentOrder(tx: Transaction, orderId: number) {
  const detail = await findOrderDetail(tx, orderId);
  if (detail === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  const dto = presentOrder(detail);
  assertOrderTotalWithinLimit(dto.totalAmount);
  const updated = await updateOrderTotal(tx, orderId, dto.totalAmount);
  return { ...dto, updatedAt: updated.updatedAt.toISOString() };
}

/** Insert this round's lines (if any) under the caller's order lock. */
async function applyEntryLines(
  tx: Transaction,
  employeeId: number,
  orderId: number,
  lines: readonly OrderLineInput[],
  priceByItemId: ReadonlyMap<number, number>,
) {
  if (lines.length > 0) {
    await addOrderLines(tx, employeeId, orderId, lines, priceByItemId);
  }
}

/** Attach the committed order to its request key, persist its total, and present the result. */
async function completeEntry(
  tx: Transaction,
  orderId: number,
  created: boolean,
  entryKey: { id: number } | null,
) {
  if (entryKey !== null) {
    await attachOrderEntryKeyOrder(tx, entryKey.id, orderId);
  }
  return { order: await persistAndPresentOrder(tx, orderId), created };
}

/**
 * Insert an add-on round as new rows, then audit the whole line set before and
 * after so a reviewer can see exactly which lines the request added.
 */
async function addOrderLines(
  tx: Transaction,
  employeeId: number,
  orderId: number,
  lines: readonly OrderLineInput[],
  priceByItemId: ReadonlyMap<number, number>,
) {
  const beforeLines = await findOrderItemSnapshots(tx, orderId);
  const beforeIds = new Set(beforeLines.map((line) => line.id));
  await createOrderItems(
    tx,
    lines.map((line) => ({
      orderId,
      menuItemId: line.menuItemId,
      quantity: line.quantity,
      unitPrice: unitPriceFor(priceByItemId, line.menuItemId),
      notes: line.notes ?? null,
    })),
  );
  const afterLines = await findOrderItemSnapshots(tx, orderId);
  await audit(tx, {
    action: "ORDER_ITEMS_CHANGED",
    entityType: ORDER_ENTITY_TYPE,
    entityKey: { id: orderId },
    employeeId,
    details: {
      orderId,
      beforeLines: auditedLines(beforeLines),
      afterLines: auditedLines(afterLines),
      addedLines: auditedLines(
        afterLines.filter((line) => !beforeIds.has(line.id)),
      ),
    },
  });
}

/**
 * Lock an existing candidate open order and confirm it is still OPEN before
 * reusing it; otherwise create a new OPEN order for the service context.
 */
async function reuseOrCreateContextOrder(
  tx: Transaction,
  employeeId: number,
  openOrder: { id: number } | null,
  createOrderRow: () => Promise<{ id: number }>,
  context: OrderCreationContext,
) {
  if (openOrder !== null) {
    const locked = await lockOrderRow(tx, openOrder.id);
    if (locked?.status === "OPEN") {
      return { orderId: locked.id, created: false };
    }
  }
  const order = await createOrderRow();
  await recordOrderCreated(tx, employeeId, order.id, context);
  return { orderId: order.id, created: true };
}

/**
 * Enter one dine-in round. Lock order is always context -> orders ->
 * order_idempotency_keys -> menu_items, matching add-on writes so concurrent
 * order entry and add-ons never deadlock on menu_items vs. orders.
 */
async function createDineInEntry(
  tx: Transaction,
  employeeId: number,
  input: DineInOrderEntry,
  shiftId: number,
  fingerprint: string,
) {
  const table = await lockTableContext(tx, input.diningTableId);
  assertTableServiceable(table);
  await occupyTable(tx, input.diningTableId);

  const openOrder = await findOpenOrderForDiningTable(tx, input.diningTableId);
  const { orderId, created } = await reuseOrCreateContextOrder(
    tx,
    employeeId,
    openOrder,
    () =>
      createDiningTableOrder(tx, {
        createdInShiftId: shiftId,
        diningTableId: input.diningTableId,
      }),
    {
      serviceType: input.serviceType,
      diningTableId: input.diningTableId,
      createdInShiftId: shiftId,
    },
  );
  const entryKey = await claimEntryKey(tx, input.requestId, fingerprint);
  const priceByItemId = await resolveEntryPrices(tx, input.lines);
  await applyEntryLines(tx, employeeId, orderId, input.lines, priceByItemId);
  return completeEntry(tx, orderId, created, entryKey);
}

/**
 * Enter one study-room round. The active rental row is locked first, then the
 * reused or created order, then the request key and menu items, matching the
 * global lock order across all order mutations.
 */
async function createStudyRoomEntry(
  tx: Transaction,
  employeeId: number,
  input: StudyRoomOrderEntry,
  shiftId: number,
  fingerprint: string,
) {
  const rental = await lockActiveRental(tx, input.roomRentalId);
  const openOrder = await findOpenOrderForRentalChain(tx, rental.chainIds);
  const { orderId, created } = await reuseOrCreateContextOrder(
    tx,
    employeeId,
    openOrder,
    () =>
      createRoomChargeOrder(tx, {
        createdInShiftId: shiftId,
        roomRentalId: rental.id,
      }),
    {
      serviceType: input.serviceType,
      roomRentalId: rental.id,
      createdInShiftId: shiftId,
    },
  );
  const entryKey = await claimEntryKey(tx, input.requestId, fingerprint);
  const priceByItemId = await resolveEntryPrices(tx, input.lines);
  await applyEntryLines(tx, employeeId, orderId, input.lines, priceByItemId);
  return completeEntry(tx, orderId, created, entryKey);
}

/**
 * Enter one takeaway order. The request key is claimed before menu-item locks,
 * so a concurrent identical submit blocks on the unique key row, loses the
 * insert, and replays the committed order from a fresh transaction.
 */
async function createTakeawayEntry(
  tx: Transaction,
  employeeId: number,
  input: TakeawayOrderEntry,
  shiftId: number,
  fingerprint: string,
) {
  const entryKey = await claimEntryKey(tx, input.requestId, fingerprint);
  const order = await createTakeawayOrder(tx, { createdInShiftId: shiftId });
  await recordOrderCreated(tx, employeeId, order.id, {
    serviceType: input.serviceType,
    createdInShiftId: shiftId,
  });
  const priceByItemId = await resolveEntryPrices(tx, input.lines);
  await applyEntryLines(tx, employeeId, order.id, input.lines, priceByItemId);
  return completeEntry(tx, order.id, true, entryKey);
}

async function createOrderEntry(
  tx: Transaction,
  token: string,
  input: OrderEntryInput,
  fingerprint: string,
  key: OrderRequestKey | undefined,
) {
  const actor = await authorize(tx, token, ORDERS_MANAGE_PERMISSION);
  const replay = await findCommittedReplay(tx, key);
  if (replay !== null) return replay;
  const openShift = await requireOpenShiftOrCommittedReplay(tx, key);
  if ("replayOrderId" in openShift) return openShift;
  if (input.serviceType === "DINE_IN") {
    return createDineInEntry(tx, actor.id, input, openShift.shiftId, fingerprint);
  }
  if (input.serviceType === "STUDY_ROOM") {
    return createStudyRoomEntry(
      tx,
      actor.id,
      input,
      openShift.shiftId,
      fingerprint,
    );
  }
  return createTakeawayEntry(tx, actor.id, input, openShift.shiftId, fingerprint);
}

/** Read a replay only after releasing the write transaction and its locks. */
async function withRequestKeyReplay<T extends { order: ReturnType<typeof presentOrder> }>(
  token: string,
  key: OrderRequestKey | undefined,
  write: () => Promise<T | OrderReplay>,
  presentReplay: (order: T["order"]) => T,
): Promise<T> {
  const result = await write().catch(async (error: unknown) => {
    if (key === undefined || !isUniqueEntryConflict(error)) throw error;
    const replay = await transaction(async (tx) => {
      await authorize(tx, token, ORDERS_MANAGE_PERMISSION);
      return findCommittedReplay(tx, key);
    });
    if (replay === null) throw error;
    return replay;
  });
  if (!("replayOrderId" in result)) return result;
  const order = await readOrderDetail(token, result.replayOrderId);
  return presentReplay(order);
}

/** Enter a counter order or replay the order already committed for the request key. */
export function createOrder(token: string, input: OrderEntryInput) {
  const fingerprint = orderEntryFingerprint(input);
  const key = input.requestId === undefined
    ? undefined
    : { scope: ORDER_ENTRY_SCOPE, requestId: input.requestId, fingerprint };
  return withRequestKeyReplay(
    token,
    key,
    () => transaction((tx) => createOrderEntry(tx, token, input, fingerprint, key)),
    (order) => ({ order, created: false }),
  );
}

/** Only an OPEN order accepts an add-on round; paid and cancelled history is immutable. */
function assertOrderOpenForAppend(status: OrderStatus) {
  if (status === "PAID") {
    throw new ApiError(
      409,
      "ORDER_ALREADY_PAID",
      "Append items by creating a new order with POST /api/v1/orders.",
    );
  }
  if (status === "CANCELLED") throw new ApiError(409, "ORDER_NOT_OPEN");
}

/**
 * Match entry and checkout lock order: rental first, then order. Defer rental
 * refusals until the order lock so a committed replay or a closed-order error
 * keeps its existing precedence.
 */
async function lockAppendRental(tx: Transaction, orderId: number): Promise<ApiError | null> {
  const rentalId = await findOrderRentalId(tx, orderId);
  if (rentalId === null) return null;
  try {
    await lockActiveRental(tx, rentalId);
    return null;
  } catch (error) {
    if (
      error instanceof ApiError &&
      (error.code === "RENTAL_NOT_FOUND" || error.code === "RENTAL_NOT_IN_USE")
    ) {
      return error;
    }
    throw error;
  }
}

async function addItemsToOrder(
  tx: Transaction,
  token: string,
  orderId: number,
  input: OrderItemsInput,
  key: OrderRequestKey,
) {
  const actor = await authorize(tx, token, ORDERS_MANAGE_PERMISSION);
  const replay = await findCommittedReplay(tx, key);
  if (replay !== null) return replay;
  const openShift = await requireOpenShiftOrCommittedReplay(tx, key);
  if ("replayOrderId" in openShift) return openShift;

  const rentalError = await lockAppendRental(tx, orderId);
  const order = await lockOrderRow(tx, orderId);
  if (order === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  const lockedReplay = await findCommittedReplay(tx, key);
  if (lockedReplay !== null) return lockedReplay;
  assertOrderOpenForAppend(order.status);
  if (rentalError !== null) throw rentalError;
  await createOrderEntryKey(tx, {
    scope: key.scope,
    requestKey: key.requestId,
    requestFingerprint: key.fingerprint,
    orderId,
  });
  const priceByItemId = await resolveEntryPrices(tx, input.lines);
  await addOrderLines(tx, actor.id, orderId, input.lines, priceByItemId);
  return { order: await persistAndPresentOrder(tx, orderId), replayed: false };
}

/**
 * Append an add-on round to one order. Every requested line becomes a new
 * `OrderItem` row, even when the same menu item is already on the order, so
 * earlier lines keep their original price snapshot, preparation counts, and wait
 * clock while each new line captures the current menu price and starts its own
 * wait clock. A paid order is never modified: its context gets a new order
 * through `POST /api/v1/orders` instead.
 */
export function appendOrderItems(
  token: string,
  orderId: number,
  input: OrderItemsInput,
) {
  const key = {
    scope: `${ORDER_ITEM_ADD_SCOPE}:${orderId}`,
    requestId: input.requestId,
    fingerprint: orderItemsFingerprint(orderId, input.lines),
  };
  return withRequestKeyReplay(
    token,
    key,
    () => transaction((tx) => addItemsToOrder(tx, token, orderId, input, key)),
    (order) => ({ order, replayed: true }),
  );
}
