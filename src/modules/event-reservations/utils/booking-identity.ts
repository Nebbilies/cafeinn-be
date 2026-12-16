import { BOOKING_CODE_MIN_DIGITS, BOOKING_CODE_PREFIX } from "../constants/event-reservations.constants.ts";
import {
  normalizeEmail,
  normalizePhone as normalizeSharedPhone,
  storedPhoneFormats,
} from "../../../common/booking-identity.ts";

export { normalizeEmail, storedPhoneFormats };

/**
 * Event booking keeps its documented 7 to 15 digit range; room booking requires at least 10.
 */
export function normalizePhone(value: string | null | undefined) {
  return normalizeSharedPhone(value, 7);
}

export function bookingCode(id: number) {
  return BOOKING_CODE_PREFIX + String(id).padStart(BOOKING_CODE_MIN_DIGITS, "0");
}

export function bookingId(code: string) {
  return Number(code.slice(BOOKING_CODE_PREFIX.length));
}
