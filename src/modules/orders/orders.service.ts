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
  ORDER_ITEM_EDIT_SCOPE,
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
  deleteOrderItemRow,
  findOpenOrderForDiningTable,
  findOpenOrderForRentalChain,
  findOrderDetail,
  findOrderEntryKey,
  findOrderItemSnapshots,
  hasOrderItemCancellationRequest,
  lockOrderItemRow,
  lockOrderRow,
  updateOrderItemLine,
  updateOrderTotal,
  type LockedOrderItem,
  type OrderItemSnapshot,
} from "./orders.repository.ts";
import type {
  DineInOrderEntry,
  OpenOrderQuery,
  OrderEntryInput,
  OrderItemEditInput,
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

async function presentOrderById(tx: Transaction, orderId: number) {
  const record = await findOrderDetail(tx, orderId);
  if (record === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  return presentOrder(record);
}

async function presentEntryResult(
  tx: Transaction,
  orderId: number,
  created: boolean,
) {
  return { order: await presentOrderById(tx, orderId), created };
}

/**
 * The committed order of one request key, or null when none exists. A different
 * payload under an already-used key is a conflict, never a second write.
 */
async function findCommittedKeyOrderId(
  tx: Transaction,
  scope: string,
  requestId: string,
  fingerprint: string,
): Promise<number | null> {
  const existing = await findOrderEntryKey(tx, scope, requestId);
  if (existing === null) return null;
  if (existing.orderId === null || existing.requestFingerprint !== fingerprint) {
    throw new ApiError(409, "ORDER_REQUEST_CONFLICT");
  }
  return existing.orderId;
}

/** The committed entry result of the same request key, or null when none exists. */
async function findReplay(
  tx: Transaction,
  requestId: string,
  fingerprint: string,
) {
  const orderId = await findCommittedKeyOrderId(
    tx,
    ORDER_ENTRY_SCOPE,
    requestId,
    fingerprint,
  );
  if (orderId === null) return null;
  return presentEntryResult(tx, orderId, false);
}

/** The committed order of one request key, or null when the key has not been written. */
async function presentCommittedReplay(
  tx: Transaction,
  scope: string,
  requestId: string,
  fingerprint: string,
) {
  const orderId = await findCommittedKeyOrderId(tx, scope, requestId, fingerprint);
  return orderId === null ? null : presentOrderById(tx, orderId);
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
async function requireOpenShiftOrCommittedReplay<T>(
  tx: Transaction,
  requestId: string | undefined,
  scope: string,
  fingerprint: string,
  replayResult: (orderId: number) => Promise<T>,
): Promise<{ shiftId: number } | { replay: T }> {
  try {
    const shift = await requireOpenShift(tx);
    return { shiftId: shift.id };
  } catch (error) {
    if (requestId === undefined || !isShiftNotOpen(error)) throw error;
    const orderId = await findCommittedKeyOrderId(
      tx,
      scope,
      requestId,
      fingerprint,
    );
    if (orderId === null) throw error;
    return { replay: await replayResult(orderId) };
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
) {
  const actor = await authorize(tx, token, ORDERS_MANAGE_PERMISSION);
  if (input.requestId !== undefined) {
    const replay = await findReplay(tx, input.requestId, fingerprint);
    if (replay !== null) return replay;
  }
  const openShift = await requireOpenShiftOrCommittedReplay(
    tx,
    input.requestId,
    ORDER_ENTRY_SCOPE,
    fingerprint,
    (orderId) => presentEntryResult(tx, orderId, false),
  );
  if ("replay" in openShift) return openShift.replay;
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

async function replayCommittedEntry(
  tx: Transaction,
  token: string,
  requestId: string,
  fingerprint: string,
) {
  await authorize(tx, token, ORDERS_MANAGE_PERMISSION);
  return findReplay(tx, requestId, fingerprint);
}

/**
 * Run one request-keyed write. Losing the unique-key race to a concurrent
 * identical submit replays the committed result instead of failing, and a key
 * that still has no committed result rethrows the original conflict.
 */
async function withRequestKeyReplay<T>(
  write: () => Promise<T>,
  replay: () => Promise<T | null>,
): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (!isUniqueEntryConflict(error)) throw error;
    const committed = await replay();
    if (committed === null) throw error;
    return committed;
  }
}

/**
 * Counter order entry for every service context. A request key is claimed inside
 * the write transaction, so concurrent submissions serialize on the idempotency
 * unique key and a committed replay returns the original order without touching
 * its lines. Losing the unique-key race replays from a fresh transaction.
 */
export function createOrder(token: string, input: OrderEntryInput) {
  const fingerprint = orderEntryFingerprint(input);
  const { requestId } = input;
  return withRequestKeyReplay(
    () => transaction((tx) => createOrderEntry(tx, token, input, fingerprint)),
    () =>
      requestId === undefined
        ? Promise.resolve(null)
        : transaction(
            (tx) => replayCommittedEntry(tx, token, requestId, fingerprint),
            "RepeatableRead",
          ),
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
 * Append one add-on round to an existing order. The order row is locked before
 * any line write, so concurrent add-ons serialize on that row and each add-on
 * sees the lines committed before it. The request key is claimed under that lock,
 * so a concurrent identical submit loses the unique-key insert, rolls back its
 * copy of the round, and replays the committed order instead of appending twice.
 */
async function addItemsToOrder(
  tx: Transaction,
  token: string,
  orderId: number,
  input: OrderItemsInput,
  scope: string,
  fingerprint: string,
) {
  const actor = await authorize(tx, token, ORDERS_MANAGE_PERMISSION);
  const replayedOrder = await presentCommittedReplay(
    tx,
    scope,
    input.requestId,
    fingerprint,
  );
  if (replayedOrder !== null) return { order: replayedOrder, replayed: true };
  const openShift = await requireOpenShiftOrCommittedReplay(
    tx,
    input.requestId,
    scope,
    fingerprint,
    async (orderId) => ({
      order: await presentOrderById(tx, orderId),
      replayed: true,
    }),
  );
  if ("replay" in openShift) return openShift.replay;
  const order = await lockOrderRow(tx, orderId);
  if (order === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  const lockedReplayOrder = await presentCommittedReplay(
    tx,
    scope,
    input.requestId,
    fingerprint,
  );
  if (lockedReplayOrder !== null) {
    return { order: lockedReplayOrder, replayed: true };
  }
  assertOrderOpenForAppend(order.status);
  await createOrderEntryKey(tx, {
    scope,
    requestKey: input.requestId,
    requestFingerprint: fingerprint,
    orderId,
  });
  const priceByItemId = await resolveEntryPrices(tx, input.lines);
  await addOrderLines(tx, actor.id, orderId, input.lines, priceByItemId);
  return { order: await persistAndPresentOrder(tx, orderId), replayed: false };
}

/** The committed order of one request key, or null when none exists. */
async function replayCommittedOrder(
  tx: Transaction,
  token: string,
  scope: string,
  requestId: string,
  fingerprint: string,
) {
  await authorize(tx, token, ORDERS_MANAGE_PERMISSION);
  const orderId = await findCommittedKeyOrderId(
    tx,
    scope,
    requestId,
    fingerprint,
  );
  if (orderId === null) return null;
  return { order: await presentOrderById(tx, orderId) };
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
  const scope = `${ORDER_ITEM_ADD_SCOPE}:${orderId}`;
  const fingerprint = orderItemsFingerprint(orderId, input.lines);
  return withRequestKeyReplay(
    () =>
      transaction((tx) =>
        addItemsToOrder(tx, token, orderId, input, scope, fingerprint),
      ),
    () =>
      transaction(async (tx) => {
        const committed = await replayCommittedOrder(
          tx,
          token,
          scope,
          input.requestId,
          fingerprint,
        );
        return committed === null ? null : { ...committed, replayed: true };
      }, "RepeatableRead"),
  );
}

/** Only an OPEN order accepts a direct line edit; closed orders are history. */
function assertOrderOpenForEdit(status: OrderStatus) {
  if (status !== "OPEN") {
    throw new ApiError(
      409,
      "ORDER_CHANGE_NOT_ALLOWED",
      "Only an OPEN order accepts line edits.",
    );
  }
}

/** The fields one edit replaces, after every rule has been evaluated. */
type OrderLineEditPlan = {
  quantity?: number;
  notes?: string | null;
  remove: boolean;
};

/**
 * Decide what one edit changes. Notes belong to units that have not reached the
 * kitchen, and a quantity may fall only to the prepared and cancelled floor, so
 * an edit never hides work already done or money already adjusted. An increase
 * is refused because it needs the add-on round's fresh price snapshot and wait
 * clock.
 */
function planOrderLineEdit(
  item: LockedOrderItem,
  input: OrderItemEditInput,
): OrderLineEditPlan {
  const committed = item.preparedQuantity + item.cancelledQuantity;
  if (input.notes !== undefined && committed > 0) {
    throw new ApiError(
      409,
      "ORDER_CHANGE_NOT_ALLOWED",
      "Notes can change only while the line has no prepared or cancelled units.",
    );
  }
  if (input.quantity === undefined) {
    return { notes: input.notes, remove: false };
  }
  if (input.quantity > item.quantity) {
    throw new ApiError(
      409,
      "ORDER_CHANGE_NOT_ALLOWED",
      "Add units through POST /api/v1/orders/:id/items so the new round gets its own price snapshot and wait clock.",
    );
  }
  if (input.quantity < committed) {
    throw new ApiError(
      409,
      "ORDER_CHANGE_NOT_ALLOWED",
      "A line cannot fall below its prepared and cancelled quantities.",
    );
  }
  return {
    quantity: input.quantity,
    notes: input.notes,
    remove: input.quantity === 0,
  };
}

type AuditedOrderLine = { quantity: number; notes: string | null };

/**
 * Apply one planned edit and audit that single line before and after it. A
 * removed line still reports its pre-edit values, and `deleted` separates a
 * removal from a reduction that keeps the line.
 */
async function applyOrderLineEdit(
  tx: Transaction,
  employeeId: number,
  orderId: number,
  item: LockedOrderItem,
  plan: OrderLineEditPlan,
) {
  const before: AuditedOrderLine = { quantity: item.quantity, notes: item.notes };
  let after: AuditedOrderLine | null = {
    quantity: plan.quantity ?? item.quantity,
    notes: plan.notes === undefined ? item.notes : plan.notes,
  };
  if (plan.remove) {
    if (await hasOrderItemCancellationRequest(tx, item.id)) {
      throw new ApiError(409, "ORDER_CHANGE_NOT_ALLOWED");
    }
    await deleteOrderItemRow(tx, item.id);
    after = null;
  } else if (plan.quantity !== undefined || plan.notes !== undefined) {
    await updateOrderItemLine(tx, item.id, {
      ...(plan.quantity === undefined ? {} : { quantity: plan.quantity }),
      ...(plan.notes === undefined ? {} : { notes: plan.notes }),
    });
  }
  await audit(tx, {
    action: "ORDER_ITEMS_CHANGED",
    entityType: ORDER_ENTITY_TYPE,
    entityKey: { id: orderId },
    employeeId,
    details: {
      orderId,
      orderItemId: item.id,
      beforeLine: before,
      afterLine: after,
      deleted: plan.remove,
    },
  });
}

/**
 * Edit one line under the order row lock, then the line row lock, matching the
 * preparation queue's lock order. The request key is claimed under those locks,
 * so a concurrent identical submit loses the unique-key insert, rolls back its
 * copy of the edit, and replays the committed order.
 */
async function editOrderLine(
  tx: Transaction,
  token: string,
  orderId: number,
  orderItemId: number,
  input: OrderItemEditInput,
  scope: string,
  fingerprint: string,
) {
  const actor = await authorize(tx, token, ORDERS_MANAGE_PERMISSION);
  const replayedOrder = await presentCommittedReplay(
    tx,
    scope,
    input.requestId,
    fingerprint,
  );
  if (replayedOrder !== null) return { order: replayedOrder };
  const openShift = await requireOpenShiftOrCommittedReplay(
    tx,
    input.requestId,
    scope,
    fingerprint,
    async (orderId) => ({ order: await presentOrderById(tx, orderId) }),
  );
  if ("replay" in openShift) return openShift.replay;
  const order = await lockOrderRow(tx, orderId);
  if (order === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  const lockedReplayOrder = await presentCommittedReplay(
    tx,
    scope,
    input.requestId,
    fingerprint,
  );
  if (lockedReplayOrder !== null) return { order: lockedReplayOrder };
  assertOrderOpenForEdit(order.status);
  const item = await lockOrderItemRow(tx, orderId, orderItemId);
  if (item === null) throw new ApiError(404, "ORDER_ITEM_NOT_FOUND");
  const plan = planOrderLineEdit(item, input);
  await createOrderEntryKey(tx, {
    scope,
    requestKey: input.requestId,
    requestFingerprint: fingerprint,
    orderId,
  });
  await applyOrderLineEdit(tx, actor.id, orderId, item, plan);
  return { order: await persistAndPresentOrder(tx, orderId) };
}

/**
 * A line edit belongs to exactly one line of one order, and an absent field is a
 * different request from an explicit null note, so both distinctions enter the
 * fingerprint.
 */
function orderItemEditFingerprint(
  orderId: number,
  orderItemId: number,
  input: OrderItemEditInput,
): string {
  return requestFingerprint({
    orderId,
    orderItemId,
    quantity: input.quantity ?? null,
    hasNotes: input.notes !== undefined,
    notes: input.notes ?? null,
  });
}

/**
 * Reduce an open order line's unprepared quantity or edit its note. Setting the
 * quantity to zero removes an entirely unprepared line while the order stays
 * OPEN, even when it was the last line. Units already prepared or cancelled are
 * never removed, `cancelledQuantity` is never modified, and a PAID or CANCELLED
 * order is never edited. Every accepted edit recomputes the three-source total
 * and is audited as ORDER_ITEMS_CHANGED with before/after values and the acting
 * employee.
 */
export function editOrderItem(
  token: string,
  orderId: number,
  orderItemId: number,
  input: OrderItemEditInput,
) {
  const scope = `${ORDER_ITEM_EDIT_SCOPE}:${orderId}:${orderItemId}`;
  const fingerprint = orderItemEditFingerprint(orderId, orderItemId, input);
  return withRequestKeyReplay(
    () =>
      transaction((tx) =>
        editOrderLine(
          tx,
          token,
          orderId,
          orderItemId,
          input,
          scope,
          fingerprint,
        ),
      ),
    () =>
      transaction(
        (tx) =>
          replayCommittedOrder(tx, token, scope, input.requestId, fingerprint),
        "RepeatableRead",
      ),
  );
}
