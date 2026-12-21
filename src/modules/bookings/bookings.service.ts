import { ApiError } from '../../common/api-error.ts';
import { pageResult } from '../../common/pagination.ts';
import { transaction, type Transaction } from '../../database/transaction.ts';
import { authorizeAnyOf } from '../auth/auth.service.ts';
import { roomWindowInterval } from '../rooms/rooms.public.ts';
import { readBookingCheckInViews } from '../rentals/rentals.check-in.view.ts';
import { BOOKING_STAFF_PERMISSIONS } from './bookings.constants.ts';
import { createHeldRoomBooking } from './bookings.creation.ts';
import {
  cancelHeldBooking,
  releaseDueHeldBooking,
} from './bookings.lifecycle.ts';
import { readBookingPolicy } from './bookings.policy.ts';
import {
  roomBookingCalendarView,
  roomBookingView,
  type BookingViewClock,
  type RoomBookingCalendarView,
  type RoomBookingView,
} from './bookings.presenter.ts';
import {
  findRoomBookingCalendarRow,
  listRoomBookingCalendarPage,
} from './bookings.repository.ts';
import type {
  RoomBookingListQuery,
  StaffAssistedBookingInput,
  StaffBookingCancellationInput,
} from './bookings.schema.ts';
import { bookingTransaction } from './bookings.transaction.ts';

/**
 * Creates a study-room booking on a guest's behalf. Counters and the sales desk hold either
 * `rooms.manage` or `sales.manage`; the acting employee names the `BOOKING_CREATED` audit row.
 * The interval is read on the fixed Asia/Ho_Chi_Minh offset, exactly as the calendars publish it.
 */
export function createStaffAssistedBooking(
  token: string,
  input: StaffAssistedBookingInput,
): Promise<RoomBookingView> {
  const interval = roomWindowInterval(input.date, input.startTime, input.endTime);
  return bookingTransaction(async (tx) => {
    const actor = await authorizeAnyOf(tx, token, BOOKING_STAFF_PERMISSIONS);
    const created = await createHeldRoomBooking(tx, {
      roomId: input.roomId,
      contactName: input.contactName,
      phone: input.phone,
      email: input.email ?? null,
      guestCount: input.guestCount,
      channel: 'STAFF_ASSISTED',
      interval,
      employeeId: actor.id,
    });
    const clock: BookingViewClock = {
      now: new Date(),
      holdGraceMinutes: created.policy.holdGraceMinutes,
    };
    const checkInViews = await readBookingCheckInViews(tx, [created.booking], clock);
    return roomBookingView(created, { ...clock, checkInViews });
  });
}

/**
 * Lists the staff calendar page by page. The count and the page rows are read in one
 * RepeatableRead transaction, so a booking committed between them cannot make `totalItems`
 * disagree with the page. The representative contact is served here only because the caller
 * holds `rooms.manage` or `sales.manage`.
 */
export function listStaffRoomBookings(
  token: string,
  query: RoomBookingListQuery,
) {
  return transaction(async (tx) => {
    await authorizeAnyOf(tx, token, BOOKING_STAFF_PERMISSIONS);
    const clock = await bookingViewClock(tx);
    const { rows, totalItems } = await listRoomBookingCalendarPage(tx, query);
    const checkInViews = await readBookingCheckInViews(tx, rows, clock);
    return pageResult(
      rows.map((row) => roomBookingCalendarView(row, { ...clock, checkInViews })),
      query,
      totalItems,
    );
  }, 'RepeatableRead');
}

/**
 * Reads one booking with its representative contact and occupying room for the staff calendar.
 * Authorization runs first, so an unauthorized caller cannot probe booking IDs. The additive
 * `checkInBlocker`, `rental`, and `CHECK_IN` eligibility are derived from the same transaction.
 */
export function staffRoomBookingDetail(token: string, id: number) {
  return transaction(async (tx) => {
    await authorizeAnyOf(tx, token, BOOKING_STAFF_PERMISSIONS);
    const clock = await bookingViewClock(tx);
    const booking = await findRoomBookingCalendarRow(tx, id);
    if (!booking) throw new ApiError(404, 'BOOKING_NOT_FOUND');
    const checkInViews = await readBookingCheckInViews(tx, [booking], clock);
    return roomBookingCalendarView(booking, { ...clock, checkInViews });
  }, 'RepeatableRead');
}

/**
 * Cancels a `HELD` booking with a mandatory reason. The booking and its `BOOKING_CANCELLED` audit
 * row change inside one transaction, and a repeated cancellation answers with the stored
 * `CANCELLED` result without a second audit row.
 */
export function cancelStaffRoomBooking(
  token: string,
  id: number,
  input: StaffBookingCancellationInput,
): Promise<RoomBookingCalendarView> {
  return bookingTransaction(async (tx) => {
    const actor = await authorizeAnyOf(tx, token, BOOKING_STAFF_PERMISSIONS);
    const transition = await cancelHeldBooking(tx, {
      bookingId: id,
      reason: input.reason,
      actorId: actor.id,
    });
    if (!transition) throw new ApiError(404, 'BOOKING_NOT_FOUND');
    return staffBookingActionView(tx, id);
  });
}

/**
 * Marks a booking `NO_SHOW` once its start plus the configured hold grace has elapsed. A hold that
 * is still inside its grace, or a booking that is already checked in, cancelled, or no-show, is
 * refused with `BOOKING_NOT_CANCELLABLE` and left untouched, so an active rental is never released
 * here. The release writes `BOOKING_HOLD_RELEASED` in the same transaction.
 */
export function markStaffRoomBookingNoShow(
  token: string,
  id: number,
): Promise<RoomBookingCalendarView> {
  return bookingTransaction(async (tx) => {
    const actor = await authorizeAnyOf(tx, token, BOOKING_STAFF_PERMISSIONS);
    const release = await releaseDueHeldBooking(tx, {
      bookingId: id,
      actorId: actor.id,
    });
    if (!release) throw new ApiError(404, 'BOOKING_NOT_FOUND');
    if (!release.applied) throw new ApiError(409, 'BOOKING_NOT_CANCELLABLE');
    return staffBookingActionView(tx, id);
  });
}

/** The policy and instant every row of one response shares, read inside the caller transaction. */
async function bookingViewClock(tx: Transaction): Promise<BookingViewClock> {
  const policy = await readBookingPolicy(tx);
  return { now: new Date(), holdGraceMinutes: policy.holdGraceMinutes };
}

/** Re-reads a transitioned booking with its room so the response matches the calendar detail. */
async function staffBookingActionView(
  tx: Transaction,
  id: number,
): Promise<RoomBookingCalendarView> {
  const clock = await bookingViewClock(tx);
  const booking = await findRoomBookingCalendarRow(tx, id);
  if (!booking) throw new ApiError(404, 'BOOKING_NOT_FOUND');
  const checkInViews = await readBookingCheckInViews(tx, [booking], clock);
  return roomBookingCalendarView(booking, { ...clock, checkInViews });
}
