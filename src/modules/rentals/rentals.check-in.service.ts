import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { normalizePhone } from "../../common/booking-identity.ts";
import { MILLISECONDS_PER_MINUTE } from "../../common/constants/time.constants.ts";
import { vietnamDate, vietnamMidnight } from "../../common/utils/time-interval.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  findBookingForCheckIn,
  lockBookingForCheckIn,
  markBookingCheckedIn,
  readBookingPolicy,
  type BookingCheckInRow,
} from "../bookings/bookings.public.ts";
import {
  assertRoomCapacity,
  assertRoomServiceable,
  hasActiveRoomRental,
  hasRoomIntervalConflict,
  hasRoomIntervalConflictExcludingBooking,
  hasUnreadyRoomRental,
  lockRoomContext,
  readEffectiveRoomPricing,
  ROOM_CLOSING_MINUTES,
  ROOM_OPENING_MINUTES,
  type EffectiveRoomPricing,
  type RoomContext,
} from "../rooms/rooms.public.ts";
import { requireOpenShift } from "../shifts/shifts.public.ts";
import { isOnHalfHourGrid } from "./rentals.billing.ts";
import {
  bookingCheckInWindow,
  type BookingCheckInWindow,
} from "./rentals.check-in.ts";
import type {
  BookingCheckInInput,
  WalkInCheckInInput,
} from "./rentals.check-in.schema.ts";
import {
  RENTALS_MANAGE_PERMISSION,
  RENTAL_ENTITY_TYPE,
  type RentalCheckInType,
} from "./rentals.constants.ts";
import type { RoomRentalDto } from "./rentals.schema.ts";
import { loadRoomRentalDto } from "./rentals.service.ts";

type NewRental = {
  roomId: number;
  roomBookingId: number | null;
  contactName: string | null;
  phone: string | null;
  guestCount: number;
  checkedInAt: Date;
  expectedCheckoutAt: Date;
  pricing: EffectiveRoomPricing;
};

type CheckInAudit = {
  rentalId: number;
  actorId: number;
  roomId: number;
  roomBookingId: number | null;
  checkInType: RentalCheckInType;
  guestCount: number;
  checkedInAt: Date;
  expectedCheckoutAt: Date;
  pricing: EffectiveRoomPricing;
};

/** Inserts one `IN_USE` rental with the server check-in instant and the pricing snapshot. */
async function insertCheckedInRental(
  tx: Transaction,
  input: NewRental,
): Promise<number> {
  const rental = await tx.roomRental.create({
    data: {
      roomId: input.roomId,
      roomBookingId: input.roomBookingId,
      contactName: input.contactName,
      phone: input.phone,
      guestCount: input.guestCount,
      checkedInAt: input.checkedInAt,
      expectedCheckoutAt: input.expectedCheckoutAt,
      hourlyRate: input.pricing.hourlyRate,
      minimumDurationMinutes: input.pricing.minimumDurationMinutes,
      roundingMinutes: input.pricing.roundingMinutes,
    },
    select: { id: true },
  });
  return rental.id;
}

/** Writes the `ROOM_CHECKED_IN` audit row of one rental. */
function auditCheckedIn(tx: Transaction, input: CheckInAudit) {
  return audit(tx, {
    employeeId: input.actorId,
    action: "ROOM_CHECKED_IN",
    entityType: RENTAL_ENTITY_TYPE,
    entityKey: { id: input.rentalId },
    details: {
      rentalId: input.rentalId,
      roomId: input.roomId,
      roomBookingId: input.roomBookingId,
      checkInType: input.checkInType,
      guestCount: input.guestCount,
      checkedInAt: input.checkedInAt.toISOString(),
      expectedCheckoutAt: input.expectedCheckoutAt.toISOString(),
      hourlyRate: input.pricing.hourlyRate,
      minimumDurationMinutes: input.pricing.minimumDurationMinutes,
      roundingBlockMinutes: input.pricing.roundingMinutes,
    },
  });
}

/** Room and capacity guards shared by booked and walk-in check-in, in the documented order. */
async function assertRoomAcceptsStay(
  tx: Transaction,
  room: RoomContext,
  input: {
    guestCount: number;
    interval: { start: Date; end: Date };
    now: Date;
    excludeBookingId?: number;
  },
): Promise<void> {
  assertRoomServiceable(room);
  if (await hasActiveRoomRental(tx, room.id)) {
    throw new ApiError(409, "ROOM_OCCUPIED");
  }
  if (await hasUnreadyRoomRental(tx, room.id)) {
    throw new ApiError(409, "ROOM_NOT_READY");
  }
  assertRoomCapacity(room, input.guestCount);
  const conflict =
    input.excludeBookingId === undefined
      ? await hasRoomIntervalConflict(tx, room.id, input.interval, input.now)
      : await hasRoomIntervalConflictExcludingBooking(
          tx,
          room.id,
          input.interval,
          input.excludeBookingId,
          input.now,
        );
  if (conflict) throw new ApiError(409, "SLOT_CONFLICT");
}

function assertCheckInWindow(window: BookingCheckInWindow): void {
  if (window !== "OPEN") throw new ApiError(409, "CHECK_IN_NOT_ALLOWED");
}

/**
 * Checks in a `HELD` booking: locks the booking and its room in one transaction, verifies the
 * check-in window and room state, creates the `IN_USE` rental from the effective pricing
 * snapshot, transitions the booking to `CHECKED_IN`, and audits `ROOM_CHECKED_IN`.
 *
 * The room is locked before the booking row, matching the creation lock order of the bookings
 * module (rooms, then bookings), so concurrent creation and check-in cannot deadlock.
 */
export function checkInRoomBooking(
  token: string,
  bookingId: number,
  input: BookingCheckInInput,
  now: Date = new Date(),
): Promise<RoomRentalDto> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, RENTALS_MANAGE_PERMISSION);
    await requireOpenShift(tx);

    const located = await findBookingForCheckIn(tx, bookingId);
    if (located === null) throw new ApiError(404, "BOOKING_NOT_FOUND");
    const room = await lockRoomContext(tx, located.roomId);
    const booking = await lockBookingForCheckIn(tx, bookingId);
    if (booking === null) throw new ApiError(404, "BOOKING_NOT_FOUND");
    if (booking.roomId !== room.id) {
      // A maintenance transfer moved the booking between the room lookup and the room lock.
      throw new ApiError(409, "CHECK_IN_NOT_ALLOWED");
    }
    await assertBookingCheckInable(tx, booking, room, now, input.guestCount);

    const pricing = await readEffectiveRoomPricing(tx, room.id);
    const rentalId = await insertCheckedInRental(tx, {
      roomId: room.id,
      roomBookingId: booking.id,
      contactName: null,
      phone: null,
      guestCount: input.guestCount,
      checkedInAt: now,
      expectedCheckoutAt: booking.expectedCheckoutAt,
      pricing,
    });
    await markBookingCheckedIn(tx, booking.id);
    await auditCheckedIn(tx, {
      rentalId,
      actorId: actor.id,
      roomId: room.id,
      roomBookingId: booking.id,
      checkInType: "BOOKED",
      guestCount: input.guestCount,
      checkedInAt: now,
      expectedCheckoutAt: booking.expectedCheckoutAt,
      pricing,
    });
    return loadRoomRentalDto(tx, rentalId, now);
  });
}

/** Guard sequence of a booked check-in: status, window, then room state and capacity. */
async function assertBookingCheckInable(
  tx: Transaction,
  booking: BookingCheckInRow,
  room: RoomContext,
  now: Date,
  guestCount: number,
): Promise<void> {
  if (booking.status !== "HELD") {
    throw new ApiError(409, "CHECK_IN_NOT_ALLOWED");
  }
  const policy = await readBookingPolicy(tx);
  assertCheckInWindow(
    bookingCheckInWindow(booking, now, policy.holdGraceMinutes),
  );
  await assertRoomAcceptsStay(tx, room, {
    guestCount,
    interval: { start: now, end: booking.expectedCheckoutAt },
    now,
    excludeBookingId: booking.id,
  });
}

/** Opening-day bounds of the Vietnam calendar date containing `now`. */
function openingDay(now: Date): { opensAt: Date; closesAt: Date } {
  const midnight = vietnamMidnight(vietnamDate(now));
  return {
    opensAt: new Date(
      midnight.getTime() + ROOM_OPENING_MINUTES * MILLISECONDS_PER_MINUTE,
    ),
    closesAt: new Date(
      midnight.getTime() + ROOM_CLOSING_MINUTES * MILLISECONDS_PER_MINUTE,
    ),
  };
}

/**
 * Validates a walk-in expected checkout: strictly after now, on the 30-minute grid, and no later
 * than today's closing time while the cafe itself is open. Everything else is
 * `400 INVALID_TIME_RANGE`.
 */
function assertWalkInExpectedCheckout(expectedCheckoutAt: Date, now: Date): void {
  const { opensAt, closesAt } = openingDay(now);
  if (
    now < opensAt ||
    now >= closesAt ||
    expectedCheckoutAt <= now ||
    expectedCheckoutAt > closesAt ||
    !isOnHalfHourGrid(expectedCheckoutAt)
  ) {
    throw new ApiError(400, "INVALID_TIME_RANGE");
  }
}

/**
 * Starts a walk-in stay without a booking: requires an open cashier shift, a serviceable room
 * with free capacity and no active or unready stay, and a free schedule for `[now, expected
 * checkout)`. No order is created; ordering, transfer, and checkout open the room-charge order.
 */
export function startWalkInRental(
  token: string,
  input: WalkInCheckInInput,
  now: Date = new Date(),
): Promise<RoomRentalDto> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, RENTALS_MANAGE_PERMISSION);
    await requireOpenShift(tx);
    const expectedCheckoutAt = new Date(input.expectedCheckoutAt);
    assertWalkInExpectedCheckout(expectedCheckoutAt, now);
    const phone = normalizePhone(input.phone);
    if (phone === null) throw new ApiError(400, "INVALID_INPUT");

    const room = await lockRoomContext(tx, input.roomId);
    await assertRoomAcceptsStay(tx, room, {
      guestCount: input.guestCount,
      interval: { start: now, end: expectedCheckoutAt },
      now,
    });

    const pricing = await readEffectiveRoomPricing(tx, room.id);
    const rentalId = await insertCheckedInRental(tx, {
      roomId: room.id,
      roomBookingId: null,
      contactName: input.contactName,
      phone,
      guestCount: input.guestCount,
      checkedInAt: now,
      expectedCheckoutAt,
      pricing,
    });
    await auditCheckedIn(tx, {
      rentalId,
      actorId: actor.id,
      roomId: room.id,
      roomBookingId: null,
      checkInType: "WALK_IN",
      guestCount: input.guestCount,
      checkedInAt: now,
      expectedCheckoutAt,
      pricing,
    });
    return loadRoomRentalDto(tx, rentalId, now);
  });
}
