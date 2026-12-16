import { MILLISECONDS_PER_MINUTE } from "../../../common/constants/time.constants.ts";

export const BOOKING_CODE_PREFIX = "SK-";
export const BOOKING_CODE_MIN_DIGITS = 6;
export const BOOKING_BODY_LIMIT_BYTES = 8 * 1024;
export const BOOKING_REQUESTS_PER_MINUTE = {
  create: 30,
  requestCode: 10,
  verifyCode: 30,
  lookup: 60,
  cancel: 30,
  guestResend: 10,
  staffResend: 15,
} as const;
export const BOOKING_WRITE_ATTEMPTS = 3;
export const OTP_DURATION_MINUTES = 10;
export const OTP_DIGITS = 6;
export const OTP_DURATION_MS = OTP_DURATION_MINUTES * MILLISECONDS_PER_MINUTE;
export const OTP_COOLDOWN_MS = MILLISECONDS_PER_MINUTE;
export const OTP_ATTEMPTS = 5;
export const MANAGEMENT_DURATION_MS = 15 * MILLISECONDS_PER_MINUTE;
export const RECONCILIATION_POLL_MS = 30_000;
export const RECONCILIATION_EVENT_LIMIT = 10;
export const RECONCILIATION_BOOKING_LIMIT = 100;

export const ACTIVE_HOLD_STATES = ["HELD", "PARTIALLY_ARRIVED"] as const;
export const CANCELLATION_BLOCKS = [
  "BOOKING_ALREADY_CANCELLED", "BOOKING_ALREADY_CHECKED_IN",
  "BOOKING_HOLD_UNAVAILABLE", "BOOKING_CANCELLATION_CLOSED",
] as const;
export const DELIVERY_STATES = ["SENT", "FAILED", "UNCERTAIN", "NO_EMAIL"] as const;
export const BOOKING_DELIVERY_ENTITY = "EventBookingDelivery";
