import { z } from "zod";
import { MAX_SIGNED_INT } from "../../common/constants/database-limits.constants.ts";
import { positiveIntId } from "../../common/schemas/positive-int-id.schema.ts";

const id = z.int().positive().max(MAX_SIGNED_INT);
const money = z.int().nonnegative();
const instant = z.iso.datetime();
const serviceType = z.enum(["DINE_IN", "STUDY_ROOM", "TAKEAWAY"]);
const orderStatus = z.enum(["OPEN", "PAID", "CANCELLED"]);

export const orderId = positiveIntId.transform(Number);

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

export type OpenOrderQuery = z.infer<typeof openOrderQuery>;
