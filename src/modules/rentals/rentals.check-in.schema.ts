import { z } from "zod";
import { normalizePhone } from "../../common/booking-identity.ts";
import { resourceIdValue } from "../../common/schemas/resource-id.schema.ts";
import {
  MAX_BOOKING_CONTACT_NAME_LENGTH,
  MAX_BOOKING_PHONE_INPUT_LENGTH,
} from "../bookings/bookings.constants.ts";
import { MAX_ROOM_CAPACITY } from "../rooms/rooms.constants.ts";

/** Actual guest count of a booked check-in; the room capacity check answers 409, not 400. */
export const bookingCheckIn = z.strictObject({
  guestCount: z.int().min(1).max(MAX_ROOM_CAPACITY),
});

export type BookingCheckInInput = z.output<typeof bookingCheckIn>;

/**
 * Walk-in check-in body. The contact name and phone follow the assisted-booking rules, and
 * `expectedCheckoutAt` is an ISO instant; the service rejects an off-grid, past, or out-of-hours
 * value with 400 INVALID_TIME_RANGE because those checks depend on the server clock.
 */
export const walkInCheckIn = z.strictObject({
  roomId: resourceIdValue,
  expectedCheckoutAt: z.iso.datetime({ offset: true }),
  contactName: z.string().trim().min(1).max(MAX_BOOKING_CONTACT_NAME_LENGTH),
  phone: z
    .string()
    .trim()
    .min(1)
    .max(MAX_BOOKING_PHONE_INPUT_LENGTH)
    .refine((value) => normalizePhone(value) !== null, "Use a valid phone number."),
  guestCount: z.int().min(1).max(MAX_ROOM_CAPACITY),
});

export type WalkInCheckInInput = z.output<typeof walkInCheckIn>;
