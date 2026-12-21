import { z } from "zod";
import { positiveIntId } from "../../common/schemas/positive-int-id.schema.ts";
import {
  RENTAL_ALLOWED_ACTIONS,
  RENTAL_CHECK_IN_TYPES,
  RENTAL_END_REASONS,
  RENTAL_ORDER_STATUSES,
  RENTAL_READY_BLOCKERS,
  ROOM_RENTAL_STATUSES,
} from "./rentals.constants.ts";

export const rentalId = positiveIntId.transform(Number);

const money = z.int().min(0);
const minutes = z.int().min(0);

export const rentalSnapshotDto = z.object({
  hourlyRate: money,
  minimumDurationMinutes: minutes,
  roundingBlockMinutes: z.int().positive(),
});

export const rentalBillingDto = z.object({
  actualMinutes: minutes,
  billableMinutes: minutes,
  amount: money,
});

export const rentalOrderDto = z.object({
  id: z.int().positive(),
  code: z.string(),
  status: z.enum(RENTAL_ORDER_STATUSES),
  roomCharge: money,
  itemsAmount: money,
  paidAmount: money,
  total: money,
});

export const roomRentalDto = z.object({
  id: z.int().positive(),
  room: z.object({
    id: z.int().positive(),
    code: z.string(),
    name: z.string(),
  }),
  booking: z
    .object({
      id: z.int().positive(),
      code: z.string(),
    })
    .nullable(),
  checkInType: z.enum(RENTAL_CHECK_IN_TYPES),
  contactName: z.string(),
  phone: z.string(),
  guestCount: z.int().positive(),
  checkedInAt: z.iso.datetime(),
  expectedCheckoutAt: z.iso.datetime(),
  checkedOutAt: z.iso.datetime().nullable(),
  snapshot: rentalSnapshotDto,
  status: z.enum(ROOM_RENTAL_STATUSES),
  endReason: z.enum(RENTAL_END_REASONS).nullable(),
  movedFromRentalId: z.int().positive().nullable(),
  movedToRentalId: z.int().positive().nullable(),
  overstay: z.boolean(),
  estimatedAmount: money,
  billing: rentalBillingDto.nullable(),
  order: rentalOrderDto.nullable(),
  readyBlockers: z.array(z.enum(RENTAL_READY_BLOCKERS)),
  allowedActions: z.array(z.enum(RENTAL_ALLOWED_ACTIONS)),
});

export type RoomRentalDto = z.infer<typeof roomRentalDto>;
