import type { RoomBookingStatus } from '../../generated/prisma/enums.ts';
import { bookingCodeFor } from './bookings.constants.ts';
import { cancellationDeadline, type BookingPolicy } from './bookings.policy.ts';
import type { CustomerRoomBookingRow } from './bookings.customer.repository.ts';

/**
 * One booking as its verified customer sees it: the derived booking code, the room and stay, and
 * the instant self-cancellation closes. The representative name and phone are deliberately
 * absent, because customer-facing views never expose contact details.
 */
export type CustomerRoomBookingView = {
  bookingCode: string;
  roomId: number;
  roomCode: string;
  roomName: string;
  guestCount: number;
  status: RoomBookingStatus;
  expectedCheckinAt: string;
  expectedCheckoutAt: string;
  cancellationDeadlineAt: string;
  createdAt: string;
};

export function customerRoomBookingView(
  booking: CustomerRoomBookingRow,
  policy: BookingPolicy,
): CustomerRoomBookingView {
  return {
    bookingCode: bookingCodeFor(booking.id),
    roomId: booking.roomId,
    roomCode: booking.room.code,
    roomName: booking.room.name,
    guestCount: booking.guestCount,
    status: booking.status,
    expectedCheckinAt: booking.expectedCheckinAt.toISOString(),
    expectedCheckoutAt: booking.expectedCheckoutAt.toISOString(),
    cancellationDeadlineAt: cancellationDeadline(
      booking.expectedCheckinAt,
      policy.cancellationDeadlineMinutes,
    ).toISOString(),
    createdAt: booking.createdAt.toISOString(),
  };
}
