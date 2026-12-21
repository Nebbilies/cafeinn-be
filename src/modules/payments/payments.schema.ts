import { z } from "zod";
import { MAX_SIGNED_INT } from "../../common/constants/database-limits.constants.ts";
import { positiveIntId } from "../../common/schemas/positive-int-id.schema.ts";

const id = z.int().positive().max(MAX_SIGNED_INT);
const money = z.int().nonnegative();
const instant = z.iso.datetime();

/** Path identifier of the order whose payable sources are read. */
export const paymentOrderId = positiveIntId.transform(Number);

export const itemPaymentSourceDto = z.strictObject({
  source: z.literal("ORDER_ITEMS"),
  orderId: id,
  amount: money,
  collectedAmount: money,
  refundedAmount: money,
  dueAmount: money,
});

export const eventSurchargePaymentSourceDto = z.strictObject({
  source: z.literal("EVENT_SURCHARGE"),
  eventSurchargeId: id,
  checkInId: id,
  unitPrice: money,
  amount: money,
  collectedAmount: money,
  refundedAmount: money,
  dueAmount: money,
});

export const roomRentalPaymentSourceDto = z.strictObject({
  source: z.literal("ROOM_RENTAL"),
  roomRentalId: id,
  roomId: id,
  checkedInAt: instant,
  checkedOutAt: instant.nullable(),
  amount: money,
  collectedAmount: money,
  refundedAmount: money,
  dueAmount: money,
});

export const paymentSourcesOutput = z.strictObject({
  orderId: id,
  orderCode: z.string(),
  status: z.enum(["OPEN", "PAID", "CANCELLED"]),
  serviceType: z.enum(["DINE_IN", "STUDY_ROOM", "TAKEAWAY"]),
  currency: z.literal("VND"),
  totalAmount: money,
  collectedAmount: money,
  refundedAmount: money,
  dueAmount: money,
  sources: z.strictObject({
    items: itemPaymentSourceDto,
    eventSurcharges: z.array(eventSurchargePaymentSourceDto),
    roomRentals: z.array(roomRentalPaymentSourceDto),
  }),
});

export type ItemPaymentSourceDto = z.infer<typeof itemPaymentSourceDto>;
export type EventSurchargePaymentSourceDto = z.infer<
  typeof eventSurchargePaymentSourceDto
>;
export type RoomRentalPaymentSourceDto = z.infer<
  typeof roomRentalPaymentSourceDto
>;
export type PaymentSourcesDto = z.infer<typeof paymentSourcesOutput>;
