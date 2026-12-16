import type { RoomBookingStatus } from '../../generated/prisma/enums.ts';
import {
  bookingCodeFor,
  ROOM_BOOKING_ESTIMATE_NOTE,
  type RoomBookingChannel,
} from './bookings.constants.ts';
import type { CreatedRoomBooking } from './bookings.creation.ts';
import type { RoomBookingCalendarRow } from './bookings.repository.ts';
import type { RoomEstimate } from '../rooms/rooms.public.ts';

/**
 * One booking as the staff calendar shows it: the representative contact, the room it occupies,
 * and its stay. This shape is only served behind `rooms.manage` or `sales.manage`; no public
 * response reuses it, because it carries the guest's name, phone, and email.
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
  expectedCheckinAt: string;
  expectedCheckoutAt: string;
  createdAt: string;
};

export function roomBookingCalendarView(
  booking: RoomBookingCalendarRow,
): RoomBookingCalendarView {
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

export function roomBookingView({
  booking,
  room,
  estimate,
}: CreatedRoomBooking): RoomBookingView {
  return {
    ...roomBookingCalendarView({ ...booking, room }),
    estimate,
    estimateNote: ROOM_BOOKING_ESTIMATE_NOTE,
  };
}
