/** Bounded re-resolutions when a transfer checks a rental out between the chain read and its lock. */
export const MAX_ACTIVE_RENTAL_LOCK_ATTEMPTS = 3;

/** 409 when a rental transfer chain keeps moving past the bounded lock attempts. */
export const RENTAL_TRANSFER_CHANGED = "RENTAL_TRANSFER_CHANGED";

export const RENTAL_ENTITY_TYPE = "RoomRental" as const;

/** Rental lifecycle reads and mutations require the sales-staff till permission. */
export const RENTALS_MANAGE_PERMISSION = "sales.manage" as const;

export const ROOM_RENTAL_STATUSES = [
  "IN_USE",
  "CHECKED_OUT",
  "COMPLETED",
] as const;
export type RoomRentalStatus = (typeof ROOM_RENTAL_STATUSES)[number];

export const RENTAL_END_REASONS = ["CHECKED_OUT", "MOVED"] as const;
export type RentalEndReason = (typeof RENTAL_END_REASONS)[number];

export const RENTAL_CHECK_IN_TYPES = ["BOOKED", "WALK_IN"] as const;
export type RentalCheckInType = (typeof RENTAL_CHECK_IN_TYPES)[number];

export const RENTAL_ORDER_STATUSES = ["OPEN", "PAID", "CANCELLED"] as const;
export type RentalOrderStatus = (typeof RENTAL_ORDER_STATUSES)[number];

export const RENTAL_READY_BLOCKERS = ["ORDER_UNPAID", "ITEMS_PENDING"] as const;
export type RentalReadyBlocker = (typeof RENTAL_READY_BLOCKERS)[number];

export const RENTAL_ALLOWED_ACTIONS = [
  "EXTEND",
  "MOVE",
  "CHECK_OUT",
  "CONFIRM_READY",
] as const;
export type RentalAllowedAction = (typeof RENTAL_ALLOWED_ACTIONS)[number];

/** Minutes before the booked start when a held booking may already be checked in. */
export const CHECK_IN_EARLY_MINUTES = 15;

/**
 * Why a `HELD` booking cannot be checked in now, in the order the server reports them:
 * the check-in window first, then the room state, then the schedule.
 */
export const BOOKING_CHECK_IN_BLOCKERS = [
  "TOO_EARLY",
  "ROOM_UNAVAILABLE",
  "ROOM_OCCUPIED",
  "ROOM_NOT_READY",
  "SLOT_CONFLICT",
] as const;
export type BookingCheckInBlocker = (typeof BOOKING_CHECK_IN_BLOCKERS)[number];
