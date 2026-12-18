import { z } from "zod";
import {
  MAX_SIGNED_INT,
  MAX_UNSIGNED_SMALLINT,
} from "../../common/constants/database-limits.constants.ts";
import { positiveIntId } from "../../common/schemas/positive-int-id.schema.ts";
import {
  MAX_ORDER_LINES_PER_REQUEST,
  MAX_ORDER_NOTE_LENGTH,
  MAX_ORDER_REQUEST_KEY_LENGTH,
} from "./orders.constants.ts";

const id = z.int().positive().max(MAX_SIGNED_INT);
const money = z.int().nonnegative();
const instant = z.iso.datetime();
const serviceType = z.enum(["DINE_IN", "STUDY_ROOM", "TAKEAWAY"]);
const orderStatus = z.enum(["OPEN", "PAID", "CANCELLED"]);

const orderResourceId = positiveIntId.transform(Number);

/** Path identifier of an order or of one of its lines. */
export const orderId = orderResourceId;
export const orderItemId = orderResourceId;

const contextId = positiveIntId.transform(Number).optional();

/**
 * Exactly one service context identifies an open order: a dining table, or a
 * study-room rental resolved through its transfer chain. Unknown query keys fail
 * the strict object, so a misspelled context never silently reads another one.
 */
export const openOrderQuery = z
  .strictObject({ tableId: contextId, rentalId: contextId })
  .refine(
    (query) =>
      (query.tableId === undefined) !== (query.rentalId === undefined),
  );

/** Derived preparation state of one line; orders have no delivery state. */
export const orderLineStatus = z.enum(["PENDING", "PREPARED", "CANCELLED"]);

export const orderLineDto = z.strictObject({
  id,
  menuItemId: id,
  menuItemName: z.string(),
  quantity: z.int().nonnegative(),
  preparedQuantity: z.int().nonnegative(),
  cancelledQuantity: z.int().nonnegative(),
  remainingQuantity: z.int().nonnegative(),
  status: orderLineStatus,
  unitPrice: money,
  lineTotal: money,
  notes: z.string().nullable(),
  createdAt: instant,
});

/** One event surcharge assigned to the order. */
export const orderSurchargeDto = z.strictObject({ id, amount: money });

/** One rental whose room charge this order collects. */
export const orderRoomChargeDto = z.strictObject({
  rentalId: id,
  roomId: id,
  amount: money,
});

export const orderDto = z.strictObject({
  id,
  code: z.string(),
  serviceType,
  status: orderStatus,
  diningTableId: id.nullable(),
  roomRentalId: id.nullable(),
  createdInShiftId: id,
  createdAt: instant,
  updatedAt: instant,
  itemsAmount: money,
  surchargeAmount: money,
  roomCharge: money,
  totalAmount: money,
  paidAmount: money,
  dueAmount: money,
  surcharges: z.array(orderSurchargeDto),
  roomCharges: z.array(orderRoomChargeDto),
  items: z.array(orderLineDto),
});

/** A context with no open order answers null rather than failing. */
export const openOrderOutput = z.strictObject({
  order: orderDto.nullable(),
});

/** One requested line snapshots the menu price when it is inserted, never later. */
export const orderLineInput = z.strictObject({
  menuItemId: id,
  quantity: z.int().min(1).max(MAX_UNSIGNED_SMALLINT),
  notes: z.string().max(MAX_ORDER_NOTE_LENGTH).nullable().optional(),
});

const requestKeyValue = z.string().min(1).max(MAX_ORDER_REQUEST_KEY_LENGTH);
const requestKey = requestKeyValue.optional();

const orderEntryLines = z
  .array(orderLineInput)
  .max(MAX_ORDER_LINES_PER_REQUEST)
  .default([]);

/**
 * A dine-in entry needs a dining table and no rental. The strict object rejects a
 * supplied `roomRentalId` or any other unknown key as invalid input, while an
 * empty `lines` array still creates a valid fee-only order.
 */
const dineInOrderEntry = z.strictObject({
  serviceType: z.literal("DINE_IN"),
  diningTableId: id,
  lines: orderEntryLines,
  requestId: requestKey,
});

/**
 * A study-room entry attaches to an active rental and no dining table. The strict
 * object rejects a supplied `diningTableId`, so a room order can never occupy a
 * floor table, while an empty `lines` array still creates a valid room-only order.
 */
const studyRoomOrderEntry = z.strictObject({
  serviceType: z.literal("STUDY_ROOM"),
  roomRentalId: id,
  lines: orderEntryLines,
  requestId: requestKey,
});

/**
 * A takeaway entry has no service context, so the strict object rejects both
 * context identifiers, and it always carries a client request key, because that
 * key is the only thing that separates a double submit from a second order.
 */
const takeawayOrderEntry = z.strictObject({
  serviceType: z.literal("TAKEAWAY"),
  lines: orderEntryLines,
  requestId: requestKeyValue,
});

/**
 * Order-entry input is a discriminated union on `serviceType`, so each service
 * context declares exactly the context fields it requires and the strict
 * variants reject a field belonging to another context.
 */
export const orderEntryInput = z.discriminatedUnion("serviceType", [
  dineInOrderEntry,
  studyRoomOrderEntry,
  takeawayOrderEntry,
]);

export const orderEntryOutput = z.strictObject({
  order: orderDto,
  /** True only when this request inserted the order, false when it reused one or replayed. */
  created: z.boolean(),
});

/**
 * An add-on round adds lines to one existing order and replaces nothing, so at
 * least one line is required and the client request key is mandatory: the key is
 * what separates a double submit from a second round.
 */
export const orderItemsInput = z.strictObject({
  lines: z.array(orderLineInput).min(1).max(MAX_ORDER_LINES_PER_REQUEST),
  requestId: requestKeyValue,
});

export const orderItemsOutput = z.strictObject({ order: orderDto });

/**
 * A line edit replaces only the fields it supplies on one existing line, so at
 * least one of `quantity` or `notes` must be present. `quantity: 0` removes an
 * entirely unprepared line, while `notes: null` clears the note. The client
 * request key is mandatory: it is what separates a double submit from a second
 * edit.
 */
export const orderItemEditInput = z
  .strictObject({
    quantity: z.int().min(0).max(MAX_UNSIGNED_SMALLINT).optional(),
    notes: z.string().max(MAX_ORDER_NOTE_LENGTH).nullable().optional(),
    requestId: requestKeyValue,
  })
  .refine((input) => input.quantity !== undefined || input.notes !== undefined);

export type OrderEntryInput = z.infer<typeof orderEntryInput>;
export type OrderLineInput = z.infer<typeof orderLineInput>;
export type OrderItemsInput = z.infer<typeof orderItemsInput>;
export type OrderItemEditInput = z.infer<typeof orderItemEditInput>;
export type DineInOrderEntry = z.infer<typeof dineInOrderEntry>;
export type StudyRoomOrderEntry = z.infer<typeof studyRoomOrderEntry>;
export type TakeawayOrderEntry = z.infer<typeof takeawayOrderEntry>;
export type OpenOrderQuery = z.infer<typeof openOrderQuery>;
