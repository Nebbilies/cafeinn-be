import { createHash } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import type { OrderServiceType } from "../../generated/prisma/enums.ts";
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
  ORDERS_MANAGE_PERMISSION,
} from "./orders.constants.ts";
import { presentOrder } from "./orders.presenter.ts";
import { recalculateOrderTotal } from "./orders.public.ts";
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
  type OrderItemSnapshot,
} from "./orders.repository.ts";
import type {
  DineInOrderEntry,
  OpenOrderQuery,
  OrderEntryInput,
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
function orderEntryFingerprint(input: OrderEntryInput): string {
  const canonical = JSON.stringify({
    serviceType: input.serviceType,
    context: entryContextPayload(input),
    lines: input.lines.map((line) => ({
      menuItemId: line.menuItemId,
      quantity: line.quantity,
      notes: line.notes ?? null,
    })),
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function isUniqueEntryConflict(error: unknown) {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

async function presentEntryResult(
  tx: Transaction,
  orderId: number,
  created: boolean,
) {
  const record = await findOrderDetail(tx, orderId);
  if (record === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  return { order: presentOrder(record), created };
}

/**
 * The committed result of the same request key, or null when none exists. A
 * different payload under an already-used key is a conflict, never a second
 * write.
 */
async function findReplay(
  tx: Transaction,
  requestId: string,
  fingerprint: string,
) {
  const existing = await findOrderEntryKey(tx, ORDER_ENTRY_SCOPE, requestId);
  if (existing === null) return null;
  if (existing.orderId === null || existing.requestFingerprint !== fingerprint) {
    throw new ApiError(409, "ORDER_REQUEST_CONFLICT");
  }
  return presentEntryResult(tx, existing.orderId, false);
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

/** Insert this round's lines, then persist the recomputed three-source total. */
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
  await recalculateOrderTotal(tx, orderId);
}

/** Attach the committed order to its request key and present the entry result. */
async function completeEntry(
  tx: Transaction,
  orderId: number,
  created: boolean,
  entryKey: { id: number } | null,
) {
  if (entryKey !== null) {
    await attachOrderEntryKeyOrder(tx, entryKey.id, orderId);
  }
  return presentEntryResult(tx, orderId, created);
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
 * Enter one dine-in round. The table lock is taken before any order write, so
 * concurrent submissions for the same table serialize and the second request
 * observes the first request's committed OPEN order instead of creating a
 * second one. A prior PAID order stays untouched and a new OPEN order starts.
 */
async function createDineInEntry(
  tx: Transaction,
  employeeId: number,
  input: DineInOrderEntry,
  shiftId: number,
  fingerprint: string,
) {
  const priceByItemId = await resolveEntryPrices(tx, input.lines);
  const entryKey = await claimEntryKey(tx, input.requestId, fingerprint);

  const table = await lockTableContext(tx, input.diningTableId);
  assertTableServiceable(table);
  await occupyTable(tx, input.diningTableId);

  const openOrder = await findOpenOrderForDiningTable(tx, input.diningTableId);
  let orderId = openOrder?.id;
  let created = false;
  if (orderId === undefined) {
    const order = await createDiningTableOrder(tx, {
      createdInShiftId: shiftId,
      diningTableId: input.diningTableId,
    });
    orderId = order.id;
    created = true;
    await recordOrderCreated(tx, employeeId, orderId, {
      serviceType: input.serviceType,
      diningTableId: input.diningTableId,
      createdInShiftId: shiftId,
    });
  }
  await applyEntryLines(tx, employeeId, orderId, input.lines, priceByItemId);
  return completeEntry(tx, orderId, created, entryKey);
}

/**
 * Enter one study-room round. The active rental row is locked first, so
 * concurrent submissions for the same stay serialize and reuse one OPEN order
 * across the rental transfer chain. The rental is never checked out here, and a
 * prior PAID order stays untouched while a new OPEN order starts for the
 * current stay.
 */
async function createStudyRoomEntry(
  tx: Transaction,
  employeeId: number,
  input: StudyRoomOrderEntry,
  shiftId: number,
  fingerprint: string,
) {
  const priceByItemId = await resolveEntryPrices(tx, input.lines);
  const entryKey = await claimEntryKey(tx, input.requestId, fingerprint);

  const rental = await lockActiveRental(tx, input.roomRentalId);
  const openOrder = await findOpenOrderForRentalChain(tx, rental.chainIds);
  let orderId = openOrder?.id;
  let created = false;
  if (orderId === undefined) {
    const order = await createRoomChargeOrder(tx, {
      createdInShiftId: shiftId,
      roomRentalId: rental.id,
    });
    orderId = order.id;
    created = true;
    await recordOrderCreated(tx, employeeId, orderId, {
      serviceType: input.serviceType,
      roomRentalId: rental.id,
      createdInShiftId: shiftId,
    });
  }
  await applyEntryLines(tx, employeeId, orderId, input.lines, priceByItemId);
  return completeEntry(tx, orderId, created, entryKey);
}

/**
 * Enter one takeaway order. There is no table or rental context to lock, so the
 * claimed request key is the only serialization point: a concurrent identical
 * submit blocks on its unique row, loses the insert, and replays the committed
 * order from a fresh transaction.
 */
async function createTakeawayEntry(
  tx: Transaction,
  employeeId: number,
  input: TakeawayOrderEntry,
  shiftId: number,
  fingerprint: string,
) {
  const priceByItemId = await resolveEntryPrices(tx, input.lines);
  const entryKey = await claimEntryKey(tx, input.requestId, fingerprint);

  const order = await createTakeawayOrder(tx, { createdInShiftId: shiftId });
  await recordOrderCreated(tx, employeeId, order.id, {
    serviceType: input.serviceType,
    createdInShiftId: shiftId,
  });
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
  const shift = await requireOpenShift(tx);
  if (input.serviceType === "DINE_IN") {
    return createDineInEntry(tx, actor.id, input, shift.id, fingerprint);
  }
  if (input.serviceType === "STUDY_ROOM") {
    return createStudyRoomEntry(tx, actor.id, input, shift.id, fingerprint);
  }
  return createTakeawayEntry(tx, actor.id, input, shift.id, fingerprint);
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
 * Counter order entry for every service context. A request key is claimed inside
 * the write transaction, so concurrent submissions serialize on the idempotency
 * unique key and a committed replay returns the original order without touching
 * its lines. Losing the unique-key race replays from a fresh transaction.
 */
export async function createOrder(token: string, input: OrderEntryInput) {
  const fingerprint = orderEntryFingerprint(input);
  const requestId = "requestId" in input ? input.requestId : undefined;
  try {
    return await transaction((tx) =>
      createOrderEntry(tx, token, input, fingerprint),
    );
  } catch (error) {
    if (requestId === undefined || !isUniqueEntryConflict(error)) throw error;
    const replay = await transaction(
      (tx) => replayCommittedEntry(tx, token, requestId, fingerprint),
      "RepeatableRead",
    );
    if (replay === null) throw error;
    return replay;
  }
}
