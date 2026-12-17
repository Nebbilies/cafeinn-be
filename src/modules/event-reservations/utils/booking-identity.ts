import { BOOKING_CODE_MIN_DIGITS, BOOKING_CODE_PREFIX } from "../constants/event-reservations.constants.ts";

export function bookingCode(id: number) {
  return BOOKING_CODE_PREFIX + String(id).padStart(BOOKING_CODE_MIN_DIGITS, "0");
}

export function bookingId(code: string) {
  return Number(code.slice(BOOKING_CODE_PREFIX.length));
}

export function normalizeEmail(value: string | null | undefined) {
  return value?.trim().toLowerCase() || null;
}
