import { MAX_SIGNED_INT } from '../../common/constants/database-limits.constants.ts';
import { ROOMS_MANAGE_PERMISSION } from '../rooms/rooms.constants.ts';

export const ROOM_BOOKING_ENTITY_TYPE = 'room_bookings';
export const MAX_BOOKING_CANCELLATION_REASON_LENGTH = 255;

/** How the booking reached the cafe; the database enum stores exactly these values. */
export const ROOM_BOOKING_CHANNELS = ['ONLINE', 'STAFF_ASSISTED'] as const;
export type RoomBookingChannel = (typeof ROOM_BOOKING_CHANNELS)[number];

/** Booking lifecycle states; creation always writes `HELD` and later flows own the rest. */
export const ROOM_BOOKING_STATUSES = [
  'HELD',
  'CHECKED_IN',
  'CANCELLED',
  'NO_SHOW',
] as const;
export type RoomBookingStatusValue = (typeof ROOM_BOOKING_STATUSES)[number];

/** Guest count of a room booking; the schema stores it as UNSIGNED TINYINT. */
export const MAX_BOOKING_GUEST_COUNT = 255;
export const MAX_BOOKING_CONTACT_NAME_LENGTH = 100;
export const MAX_BOOKING_EMAIL_LENGTH = 100;
export const MAX_BOOKING_PHONE_INPUT_LENGTH = 32;

/**
 * Actions the staff calendar may offer for one booking. The server derives them from the booking's
 * stored status and the configured hold grace; the frontend never computes eligibility itself.
 */
export const BOOKING_STAFF_ACTIONS = ['CANCEL', 'MARK_NO_SHOW'] as const;
export type BookingStaffAction = (typeof BOOKING_STAFF_ACTIONS)[number];

/**
 * Assisted booking serves the counter and sales desk: either the room grant or the sales grant
 * is enough to create a booking for a guest.
 */
export const BOOKING_STAFF_PERMISSIONS = [
  ROOMS_MANAGE_PERMISSION,
  'sales.manage',
] as const;

/**
 * Counter-readable booking reference derived from the booking ID, for example `DP007` for
 * booking 7. No column stores it, so the code stays deterministic and needs no migration.
 */
export const BOOKING_CODE_PREFIX = 'DP';
export const BOOKING_CODE_MIN_DIGITS = 3;
export const BOOKING_CODE_PATTERN = /^DP\d{3,}$/;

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

/** The created booking never carries a final price; the estimate is advisory and priced at check-in. */
export const ROOM_BOOKING_ESTIMATE_NOTE =
  'Advisory estimate only: the room minimum duration is the billing floor, and the final price is locked when the guest checks in.';

/**
 * Booking policy lives in `system_settings` so the cafe can change hold and cancellation rules
 * without a deployment. Both values are non-negative whole minutes.
 */
export const BOOKING_HOLD_GRACE_SETTING_KEY = 'bookings.hold_grace_minutes';
export const BOOKING_CANCELLATION_DEADLINE_SETTING_KEY =
  'bookings.cancellation_deadline_minutes';

/** A hold stops blocking its room this many minutes after the booked start. */
export const DEFAULT_BOOKING_HOLD_GRACE_MINUTES = 45;
/** Customers may cancel until this many minutes before the booked start. */
export const DEFAULT_BOOKING_CANCELLATION_DEADLINE_MINUTES = 6 * 60;

/** Booking writes retry this many times when InnoDB reports a deadlock or lock-wait timeout. */
export const BOOKING_WRITE_ATTEMPTS = 3;

/**
 * The hold expiry sweep converts due `HELD` bookings to `NO_SHOW` on this cadence, and releases at
 * most this many per pass, so a backlog left by downtime is worked off in bounded batches instead
 * of one long transaction.
 */
export const HOLD_EXPIRY_SWEEP_POLL_MS = 30_000;
export const HOLD_EXPIRY_SWEEP_LIMIT = 100;
