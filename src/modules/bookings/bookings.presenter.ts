import type { RoomBookingStatus } from '../../generated/prisma/enums.ts';
import {
  type BookingStaffAction,
  ROOM_BOOKING_ESTIMATE_NOTE,
  type RoomBookingChannel,
} from './bookings.constants.ts';
import { bookingCodeFor } from './utils/booking-code.ts';
import type { CreatedRoomBooking } from './bookings.creation.ts';
import {
  customerRoomBookingView,
  type CustomerRoomBookingView,
} from './bookings.customer.presenter.ts';
import { allowedBookingActions, type BookingPolicy } from './bookings.policy.ts';
import type { RoomBookingCalendarRow } from './bookings.repository.ts';
import type { RoomEstimate } from '../rooms/rooms.public.ts';
import type { BookingCheckInView } from '../rentals/rentals.check-in.ts';
import type {
  BookingCheckInBlocker,
  RoomRentalStatus,
} from '../rentals/rentals.constants.ts';

/**
 * The instant and the configured hold grace that decide the staff actions of one view. Passing them
 * in keeps every row of one response on the same clock and the same policy read. `checkInViews`
 * carries the additive check-in eligibility of the same rows when the caller computed it.
 */
export type BookingViewClock = {
  now: Date;
  holdGraceMinutes: number;
  checkInViews?: ReadonlyMap<number, BookingCheckInView>;
};

/** Additive summary of the booking's latest rental. */
export type BookingRentalReference = {
  id: number;
  status: RoomRentalStatus;
};

/**
 * One booking as the staff calendar shows it: the representative contact, the room it occupies,
 * its stay, the actions the server would accept, and the additive check-in eligibility. This shape
 * is only served behind `rooms.manage` or `sales.manage`; no public response reuses it, because it
 * carries the guest's name, phone, and email.
 */
export type RoomBookingCalendarView = {
  id: number;
  bookingCode: string;
  roomId: number;
  roomCode: string;
  roomName: string;
  contactName: string;
  phone: string;
  email: string | null;
  guestCount: number;
  channel: RoomBookingChannel;
  status: RoomBookingStatus;
  allowedActions: BookingStaffAction[];
  checkInBlocker: BookingCheckInBlocker | null;
  rental: BookingRentalReference | null;
  expectedCheckinAt: string;
  expectedCheckoutAt: string;
  createdAt: string;
};

/** `CHECK_IN` is offered exactly when the check-in view allows it and the booking is still held. */
function staffActionsWithCheckIn(
  booking: Pick<RoomBookingCalendarRow, 'id' | 'status' | 'expectedCheckinAt'>,
  clock: BookingViewClock,
): BookingStaffAction[] {
  const actions = allowedBookingActions(
    booking,
    clock.now,
    clock.holdGraceMinutes,
  );
  const checkIn = clock.checkInViews?.get(booking.id);
  if (booking.status !== 'HELD' || checkIn?.canCheckIn !== true) return actions;
  return ['CHECK_IN', ...actions];
}

export function roomBookingCalendarView(
  booking: RoomBookingCalendarRow,
  clock: BookingViewClock,
): RoomBookingCalendarView {
  const checkIn = clock.checkInViews?.get(booking.id);
  return {
    id: booking.id,
    bookingCode: bookingCodeFor(booking.id),
    roomId: booking.roomId,
    roomCode: booking.room.code,
    roomName: booking.room.name,
    contactName: booking.contactName,
    phone: booking.phone,
    email: booking.email,
    guestCount: booking.guestCount,
    channel: booking.channel,
    status: booking.status,
    allowedActions: staffActionsWithCheckIn(booking, clock),
    checkInBlocker: checkIn?.checkInBlocker ?? null,
    rental: checkIn?.rental ?? null,
    expectedCheckinAt: booking.expectedCheckinAt.toISOString(),
    expectedCheckoutAt: booking.expectedCheckoutAt.toISOString(),
    createdAt: booking.createdAt.toISOString(),
  };
}

/**
 * Assisted booking response. `estimate` is advisory and `estimateNote` says so; nothing here is
 * a locked price, because the final price is set at check-in.
 */
export type RoomBookingView = RoomBookingCalendarView & {
  estimate: RoomEstimate;
  estimateNote: string;
};

export function roomBookingView(
  { booking, room, estimate }: CreatedRoomBooking,
  clock: BookingViewClock,
): RoomBookingView {
  return {
    ...roomBookingCalendarView({ ...booking, room }, clock),
    estimate,
    estimateNote: ROOM_BOOKING_ESTIMATE_NOTE,
  };
}

/**
 * Public receipt of one online booking. The shape extends the verified-customer view, so it
 * publishes exactly what the customer lookup already publishes plus the channel and the advisory
 * estimate; the representative name, phone, and email and the staff `allowedActions` are absent by
 * construction, because no public response may carry them.
 */
export type OnlineRoomBookingView = CustomerRoomBookingView & {
  id: number;
  channel: RoomBookingChannel;
  estimate: RoomEstimate;
  estimateNote: string;
};

export function onlineRoomBookingView(
  { booking, room, estimate }: CreatedRoomBooking,
  policy: BookingPolicy,
): OnlineRoomBookingView {
  return {
    ...customerRoomBookingView(
      { ...booking, room: { code: room.code, name: room.name } },
      policy,
    ),
    id: booking.id,
    channel: booking.channel,
    estimate,
    estimateNote: ROOM_BOOKING_ESTIMATE_NOTE,
  };
}
