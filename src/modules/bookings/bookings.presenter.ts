import type { RoomBookingStatus } from '../../generated/prisma/enums.ts';
import {
  bookingCodeFor,
  ROOM_BOOKING_ESTIMATE_NOTE,
  type RoomBookingChannel,
} from './bookings.constants.ts';
import type { CreatedRoomBooking } from './bookings.creation.ts';
import type { RoomEstimate } from '../rooms/rooms.public.ts';

/**
 * Assisted booking response. `estimate` is advisory and `estimateNote` says so; nothing here is
 * a locked price, because the final price is set at check-in.
 */
export type RoomBookingView = {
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
  estimate: RoomEstimate;
  estimateNote: string;
};

export function roomBookingView({
  booking,
  room,
  estimate,
}: CreatedRoomBooking): RoomBookingView {
  return {
    id: booking.id,
    bookingCode: bookingCodeFor(booking.id),
    roomId: booking.roomId,
    roomCode: room.code,
    roomName: room.name,
    contactName: booking.contactName,
    phone: booking.phone,
    email: booking.email,
    guestCount: booking.guestCount,
    channel: booking.channel,
    status: booking.status,
    expectedCheckinAt: booking.expectedCheckinAt.toISOString(),
    expectedCheckoutAt: booking.expectedCheckoutAt.toISOString(),
    createdAt: booking.createdAt.toISOString(),
    estimate,
    estimateNote: ROOM_BOOKING_ESTIMATE_NOTE,
  };
}
