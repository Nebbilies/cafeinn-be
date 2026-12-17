import { MAX_SIGNED_INT } from '../../../common/constants/database-limits.constants.ts';
import {
  BOOKING_CODE_MIN_DIGITS,
  BOOKING_CODE_PATTERN,
  BOOKING_CODE_PREFIX,
} from '../bookings.constants.ts';

export function bookingCodeFor(bookingId: number): string {
  return BOOKING_CODE_PREFIX + String(bookingId).padStart(BOOKING_CODE_MIN_DIGITS, '0');
}

/**
 * Resolves a booking code back to its booking ID. Only the canonical form the server derives is
 * accepted, so `DP0007` and `DP7` never address booking 7.
 */
export function bookingIdFromCode(code: string): number | null {
  if (!BOOKING_CODE_PATTERN.test(code)) return null;
  const id = Number(code.slice(BOOKING_CODE_PREFIX.length));
  if (!Number.isSafeInteger(id) || id < 1 || id > MAX_SIGNED_INT) return null;
  return bookingCodeFor(id) === code ? id : null;
}
