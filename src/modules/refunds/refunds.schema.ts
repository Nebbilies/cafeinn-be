import { z } from "zod";
import {
  MAX_SIGNED_INT,
  MAX_UNSIGNED_SMALLINT,
} from "../../common/constants/database-limits.constants.ts";
import { positiveIntId } from "../../common/schemas/positive-int-id.schema.ts";
import {
  MAX_CANCELLATION_REASON_LENGTH,
  MAX_CANCELLATION_REQUEST_KEY_LENGTH,
} from "./refunds.constants.ts";

const id = z.int().positive().max(MAX_SIGNED_INT);
const quantity = z.int().nonnegative();
const money = z.int().nonnegative();
const instant = z.iso.datetime();
const orderStatus = z.enum(["OPEN", "PAID", "CANCELLED"]);

const cancellationOrderId = positiveIntId.transform(Number);

/** Path identifier of the order targeted by a cancellation endpoint. */
export const orderCancellationOrderId = cancellationOrderId;

/** Path identifier of the order item targeted by an item cancellation. */
export const itemCancellationItemId = cancellationOrderId;

const reason = z
  .string()
  .trim()
  .min(1)
  .max(MAX_CANCELLATION_REASON_LENGTH)
  .describe("Mandatory cancellation reason; surrounding whitespace is trimmed.");

const requestKey = z
  .string()
  .min(1)
  .max(MAX_CANCELLATION_REQUEST_KEY_LENGTH)
  .refine((value) => value === value.trim())
  .describe("Optional client request key without leading or trailing whitespace.")
  .optional();

export const itemCancellationInput = z.strictObject({
  quantity: z.int().min(1).max(MAX_UNSIGNED_SMALLINT),
  reason,
  requestKey,
});

export const orderCancelInput = z.strictObject({ reason });

export const itemCancellationRequestDto = z.strictObject({
  id,
  orderId: id,
  orderItemId: id,
  employeeId: id.nullable(),
  quantity: z.int().positive().max(MAX_UNSIGNED_SMALLINT),
  reason: z.string(),
  createdAt: instant,
});

export const cancelledOrderItemDto = z.strictObject({
  id,
  orderId: id,
  menuItemId: id,
  quantity,
  preparedQuantity: quantity,
  cancelledQuantity: quantity,
  remainingQuantity: quantity,
  unitPrice: money,
  lineTotal: money,
});

export const cancelledOrderAmountsDto = z.strictObject({
  orderId: id,
  status: orderStatus,
  itemsAmount: money,
  surchargeAmount: money,
  roomCharge: money,
  totalAmount: money,
  paidAmount: money,
  refundedAmount: money,
  dueAmount: money,
});

export const itemCancellationOutput = z.strictObject({
  cancellation: itemCancellationRequestDto,
  item: cancelledOrderItemDto,
  order: cancelledOrderAmountsDto,
  replayed: z.boolean(),
});

export const orderCancellationOutput = z.strictObject({
  orderId: id,
  status: z.literal("CANCELLED"),
  reason: z.string(),
  cancelledAt: instant,
});

export type ItemCancellationInput = z.infer<typeof itemCancellationInput>;
export type OrderCancelInput = z.infer<typeof orderCancelInput>;
export type ItemCancellationOutput = z.infer<typeof itemCancellationOutput>;
export type OrderCancellationOutput = z.infer<typeof orderCancellationOutput>;
