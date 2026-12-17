import { z } from "zod";
import { MAX_SIGNED_INT } from "../../../common/constants/database-limits.constants.ts";
import { resourceIdValue } from "../../../common/schemas/resource-id.schema.ts";
import { normalizePhone } from "../../../common/utils/phone.ts";
import { BOOKING_CODE_MIN_DIGITS, BOOKING_CODE_PREFIX } from "../constants/event-reservations.constants.ts";
import { bookingCode, bookingId } from "./booking-identity.ts";

const maxBookingIdDigits = String(MAX_SIGNED_INT).length;
const bookingCodePattern = new RegExp(`^${BOOKING_CODE_PREFIX}\\d{${BOOKING_CODE_MIN_DIGITS},${maxBookingIdDigits}}$`);

export const bookingCodeInput = z.string().regex(bookingCodePattern).refine((code) => {
  const id = bookingId(code);
  return resourceIdValue.safeParse(id).success && bookingCode(id) === code;
}, "Use the booking reference shown on the receipt.");

export const bookingPhone = z.string().trim().min(7).max(32)
  .refine((value) => normalizePhone(value) !== null, "Use a valid phone number.");
