import { MILLISECONDS_PER_MINUTE } from '../../common/constants/time.constants.ts';

/** The public booking body carries contacts, one interval, and one code; 8 KiB is generous. */
export const ROOM_BOOKING_BODY_LIMIT_BYTES = 8 * 1024;

/**
 * Per-caller-address budgets for the anonymous endpoints. Challenge issuance is the tighter
 * budget because every granted request sends mail; code submission allows ordinary retries.
 */
export const ROOM_BOOKING_REQUESTS_PER_MINUTE = {
  challenge: 10,
  create: 30,
  management: 30,
  lookup: 60,
  cancel: 30,
} as const;

/** A six-digit code is short enough to retype and long enough to resist guessing with the limit. */
export const ROOM_BOOKING_OTP_DIGITS = 6;
export const ROOM_BOOKING_OTP_DURATION_MINUTES = 10;
export const ROOM_BOOKING_OTP_DURATION_MS =
  ROOM_BOOKING_OTP_DURATION_MINUTES * MILLISECONDS_PER_MINUTE;
/** One issuance per recipient per minute, so a resend never floods an inbox. */
export { MILLISECONDS_PER_MINUTE as ROOM_BOOKING_OTP_COOLDOWN_MS } from '../../common/constants/time.constants.ts';
/** Wrong guesses allowed per challenge before the code is refused even when correct. */
export const ROOM_BOOKING_OTP_ATTEMPTS = 5;

/**
 * A verified email exchanges its one-time code for a management token, which authorizes lookups
 * and cancellations for a short window instead of replaying the code. Fifteen minutes is long
 * enough to review the booking list and cancel, and short enough that a leaked token lapses.
 */
export const ROOM_BOOKING_MANAGEMENT_DURATION_MINUTES = 15;
export const ROOM_BOOKING_MANAGEMENT_DURATION_MS =
  ROOM_BOOKING_MANAGEMENT_DURATION_MINUTES * MILLISECONDS_PER_MINUTE;

/**
 * Room booking challenges share the `verification_codes` table with event booking challenges.
 * Every room-scoped HMAC input carries its own domain label, and the stored hash keeps the tag,
 * so each flow can read, lock, and accept only its own rows. Both values must stay distinct from
 * the event flow's labels.
 */
export const ROOM_BOOKING_HASH_PREFIX = 'room-booking:';
export const ROOM_BOOKING_CHALLENGE_LABEL = 'room-booking-challenge';
export const ROOM_BOOKING_CODE_LABEL = 'room-booking-otp';

/** Delivery result of the confirmation email sent after the booking commits. */
export const ROOM_BOOKING_DELIVERY_STATUSES = ['SENT', 'FAILED'] as const;
export type RoomBookingDeliveryStatus = (typeof ROOM_BOOKING_DELIVERY_STATUSES)[number];

/** Outcome of consuming a submitted verification proof inside the creation transaction. */
export const ROOM_BOOKING_CODE_OUTCOMES = ['VERIFIED', 'INVALID', 'EXPIRED'] as const;
export type RoomBookingCodeOutcome = (typeof ROOM_BOOKING_CODE_OUTCOMES)[number];
