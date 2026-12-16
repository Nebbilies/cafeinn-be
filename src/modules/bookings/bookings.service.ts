import { authorizeAnyOf } from '../auth/auth.service.ts';
import { roomWindowInterval } from '../rooms/rooms.public.ts';
import { BOOKING_STAFF_PERMISSIONS } from './bookings.constants.ts';
import { createHeldRoomBooking } from './bookings.creation.ts';
import { roomBookingView, type RoomBookingView } from './bookings.presenter.ts';
import type { StaffAssistedBookingInput } from './bookings.schema.ts';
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
    return roomBookingView(
      await createHeldRoomBooking(tx, {
        roomId: input.roomId,
        contactName: input.contactName,
        phone: input.phone,
        email: input.email ?? null,
        guestCount: input.guestCount,
        channel: 'STAFF_ASSISTED',
        interval,
        employeeId: actor.id,
      }),
    );
  });
}
