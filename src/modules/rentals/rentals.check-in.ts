import { MILLISECONDS_PER_MINUTE } from "../../common/constants/time.constants.ts";
import {
  CHECK_IN_EARLY_MINUTES,
  type BookingCheckInBlocker,
  type RoomRentalStatus,
} from "./rentals.constants.ts";

/**
 * State of one held booking's check-in window:
 * - `TOO_EARLY`: before `expectedCheckinAt - 15 minutes`.
 * - `OPEN`: inside `[expectedCheckinAt - 15 minutes, expectedCheckinAt + holdGraceMinutes)`.
 * - `CLOSED`: past the hold grace, or the booked stay already ended, so the booking is no-show
 *   territory and staff must use a walk-in instead.
 */
export type BookingCheckInWindow = "TOO_EARLY" | "OPEN" | "CLOSED";

/** Resolves a held booking's check-in window at `now`. */
export function bookingCheckInWindow(
  booking: { expectedCheckinAt: Date; expectedCheckoutAt: Date },
  now: Date,
  holdGraceMinutes: number,
): BookingCheckInWindow {
  const opensAt = new Date(
    booking.expectedCheckinAt.getTime() -
      CHECK_IN_EARLY_MINUTES * MILLISECONDS_PER_MINUTE,
  );
  if (now < opensAt) return "TOO_EARLY";
  const holdExpiry = new Date(
    booking.expectedCheckinAt.getTime() +
      holdGraceMinutes * MILLISECONDS_PER_MINUTE,
  );
  if (now >= holdExpiry || booking.expectedCheckoutAt <= now) return "CLOSED";
  return "OPEN";
}

/** Room conditions that can block a check-in, already resolved from storage. */
export type BookingCheckInRoomState = {
  roomExists: boolean;
  roomServiceable: boolean;
  hasActiveRental: boolean;
  hasUnreadyRental: boolean;
  hasSlotConflict: boolean;
};

/**
 * The blocker reported for a held booking inside its check-in window. Priority matches the
 * staff booking contract: `ROOM_UNAVAILABLE` -> `ROOM_OCCUPIED` -> `ROOM_NOT_READY`
 * -> `SLOT_CONFLICT`.
 */
export function bookingCheckInBlocker(
  state: BookingCheckInRoomState,
): BookingCheckInBlocker | null {
  if (!state.roomExists || !state.roomServiceable) return "ROOM_UNAVAILABLE";
  if (state.hasActiveRental) return "ROOM_OCCUPIED";
  if (state.hasUnreadyRental) return "ROOM_NOT_READY";
  if (state.hasSlotConflict) return "SLOT_CONFLICT";
  return null;
}

/** Minimal rental reference exposed next to a booking. */
export type BookingRentalSummary = {
  id: number;
  status: RoomRentalStatus;
};

/** Additive check-in fields on the staff booking view. */
export type BookingCheckInView = {
  checkInBlocker: BookingCheckInBlocker | null;
  canCheckIn: boolean;
  rental: BookingRentalSummary | null;
};

/** Neutral check-in fields for responses that carry no staff eligibility data. */
export const NO_BOOKING_CHECK_IN: BookingCheckInView = {
  checkInBlocker: null,
  canCheckIn: false,
  rental: null,
};
