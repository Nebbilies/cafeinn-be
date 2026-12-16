export const ROOM_BOOKING_ENTITY_TYPE = 'room_bookings';
export const MAX_BOOKING_CANCELLATION_REASON_LENGTH = 255;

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
