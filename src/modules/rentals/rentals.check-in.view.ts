import type { Transaction } from "../../database/transaction.ts";
import { overlaps } from "../../common/utils/time-interval.ts";
import type { RoomBookingStatus } from "../../generated/prisma/enums.ts";
import {
  readRoomCheckInStates,
  type RoomCheckInState,
} from "../rooms/rooms.public.ts";
import { deriveRentalStatus } from "./rentals.billing.ts";
import {
  bookingCheckInBlocker,
  bookingCheckInWindow,
  type BookingCheckInView,
  type BookingCheckInWindow,
} from "./rentals.check-in.ts";
import {
  listLatestRentalsForBookings,
  type BookingRentalRow,
} from "./rentals.repository.ts";

/** Booking fields the additive check-in view derives from. */
export type BookingCheckInViewRow = {
  id: number;
  roomId: number;
  status: RoomBookingStatus;
  expectedCheckinAt: Date;
  expectedCheckoutAt: Date;
};

/** The shared clock of one booking response. */
export type BookingCheckInViewClock = {
  now: Date;
  holdGraceMinutes: number;
};

function latestRentalByBooking(
  rentals: readonly BookingRentalRow[],
): Map<number, BookingCheckInView["rental"]> {
  const latest = new Map<number, BookingCheckInView["rental"]>();
  for (const rental of rentals) {
    if (rental.roomBookingId === null) continue;
    if (latest.has(rental.roomBookingId)) continue;
    latest.set(rental.roomBookingId, {
      id: rental.id,
      status: deriveRentalStatus(rental),
    });
  }
  return latest;
}

function checkInWindows(
  rows: readonly BookingCheckInViewRow[],
  clock: BookingCheckInViewClock,
): Map<number, BookingCheckInWindow> {
  const windows = new Map<number, BookingCheckInWindow>();
  for (const row of rows) {
    windows.set(
      row.id,
      row.status === "HELD"
        ? bookingCheckInWindow(row, clock.now, clock.holdGraceMinutes)
        : "CLOSED",
    );
  }
  return windows;
}

function roomStatesInterval(
  openRows: readonly BookingCheckInViewRow[],
  now: Date,
): { start: Date; end: Date } {
  const ends = openRows.map((row) => row.expectedCheckoutAt.getTime());
  return { start: now, end: new Date(Math.max(now.getTime(), ...ends)) };
}

function viewForRow(
  row: BookingCheckInViewRow,
  window: BookingCheckInWindow,
  state: RoomCheckInState | undefined,
  rental: BookingCheckInView["rental"],
  now: Date,
): BookingCheckInView {
  if (window === "TOO_EARLY") {
    return { checkInBlocker: "TOO_EARLY", canCheckIn: false, rental };
  }
  if (window !== "OPEN") {
    return { checkInBlocker: null, canCheckIn: false, rental };
  }
  const hasSlotConflict =
    state !== undefined &&
    state.busyIntervals.some(
      (busy) =>
        busy.bookingId !== row.id &&
        overlaps(busy, { startsAt: now, endsAt: row.expectedCheckoutAt }),
    );
  const blocker = bookingCheckInBlocker({
    roomExists: state?.roomExists ?? false,
    roomServiceable: state?.roomServiceable ?? false,
    hasActiveRental: state?.hasActiveRental ?? false,
    hasUnreadyRental: state?.hasUnreadyRental ?? false,
    hasSlotConflict,
  });
  return { checkInBlocker: blocker, canCheckIn: blocker === null, rental };
}

/**
 * Derives the additive `checkInBlocker`, `rental`, and `CHECK_IN` eligibility of several
 * bookings in one pass. Only `HELD` bookings inside their window need room state; the latest
 * rental summary is read for every booking so a checked-out stay stays visible.
 */
export async function readBookingCheckInViews(
  tx: Transaction,
  rows: readonly BookingCheckInViewRow[],
  clock: BookingCheckInViewClock,
): Promise<Map<number, BookingCheckInView>> {
  const views = new Map<number, BookingCheckInView>();
  if (rows.length === 0) return views;

  const rentals = latestRentalByBooking(
    await listLatestRentalsForBookings(
      tx,
      rows.map((row) => row.id),
    ),
  );
  const windows = checkInWindows(rows, clock);
  const openRows = rows.filter((row) => windows.get(row.id) === "OPEN");
  let states = new Map<number, RoomCheckInState>();
  if (openRows.length > 0) {
    states = await readRoomCheckInStates(
      tx,
      openRows.map((row) => row.roomId),
      roomStatesInterval(openRows, clock.now),
      clock.now,
      clock.holdGraceMinutes,
    );
  }

  for (const row of rows) {
    views.set(
      row.id,
      viewForRow(
        row,
        windows.get(row.id) ?? "CLOSED",
        states.get(row.roomId),
        rentals.get(row.id) ?? null,
        clock.now,
      ),
    );
  }
  return views;
}
