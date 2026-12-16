import { ApiError } from '../../common/api-error.ts';
import { pageResult } from '../../common/pagination.ts';
import { transaction } from '../../database/transaction.ts';
import { authorizeAnyOf } from '../auth/auth.service.ts';
import { roomWindowInterval } from '../rooms/rooms.public.ts';
import { BOOKING_STAFF_PERMISSIONS } from './bookings.constants.ts';
import { createHeldRoomBooking } from './bookings.creation.ts';
import {
  roomBookingCalendarView,
  roomBookingView,
  type RoomBookingView,
} from './bookings.presenter.ts';
import {
  findRoomBookingCalendarRow,
  listRoomBookingCalendarPage,
} from './bookings.repository.ts';
import type {
  RoomBookingListQuery,
  StaffAssistedBookingInput,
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
    const { rows, totalItems } = await listRoomBookingCalendarPage(tx, query);
    return pageResult(rows.map(roomBookingCalendarView), query, totalItems);
  }, 'RepeatableRead');
}

/**
 * Reads one booking with its representative contact and occupying room for the staff calendar.
 * Authorization runs first, so an unauthorized caller cannot probe booking IDs.
 */
export function staffRoomBookingDetail(
  token: string,
  id: number,
) {
  return transaction(async (tx) => {
    await authorizeAnyOf(tx, token, BOOKING_STAFF_PERMISSIONS);
    const booking = await findRoomBookingCalendarRow(tx, id);
    if (!booking) throw new ApiError(404, 'BOOKING_NOT_FOUND');
    return roomBookingCalendarView(booking);
  });
}
