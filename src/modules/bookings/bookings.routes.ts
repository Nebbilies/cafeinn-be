import { Router } from 'express';
import { createErrorHandler } from '../../common/middleware/error-handler.ts';
import { requireToken } from '../auth/auth-cookie.ts';
import { bookingCheckIn } from '../rentals/rentals.check-in.schema.ts';
import { checkInRoomBooking } from '../rentals/rentals.check-in.service.ts';
import {
  bookingId,
  listStaffBookingsQuery,
  staffAssistedBooking,
  staffBookingCancellation,
} from './bookings.schema.ts';
import {
  cancelStaffRoomBooking,
  createStaffAssistedBooking,
  listStaffRoomBookings,
  markStaffRoomBookingNoShow,
  staffRoomBookingDetail,
} from './bookings.service.ts';

const bookingErrors = createErrorHandler({
  INVALID_INPUT:
    'Check the request body, the booking interval, or the calendar filters.',
  SESSION_REQUIRED: 'Sign in as staff to read or create room bookings.',
  FORBIDDEN:
    'Your staff account does not have rooms.manage or sales.manage permission.',
  ROOM_NOT_FOUND: 'The study room was not found.',
  ROOM_UNAVAILABLE: 'The study room is unavailable for booking.',
  ROOM_CAPACITY_EXCEEDED: 'The guest count exceeds the study room capacity.',
  BOOKING_SLOT_TAKEN:
    'The study room already has a booking or rental in that interval.',
  CUSTOMER_BOOKING_CONFLICT:
    'The guest already has an overlapping study-room booking in that interval.',
  BOOKING_CONFLICT:
    'Booking is busy. Try again shortly.',
  BOOKING_POLICY_INVALID: 'The configured booking policy is invalid.',
  ROOM_POLICY_INVALID: 'The configured room pricing policy is invalid.',
  BOOKING_NOT_FOUND: 'The room booking was not found.',
  BOOKING_NOT_CANCELLABLE:
    'This booking can no longer be cancelled or marked no-show: it is checked in, already settled, or still inside its hold grace.',
  CHECK_IN_NOT_ALLOWED:
    'This booking cannot be checked in now: it is not held, or the current time is outside its check-in window.',
  SHIFT_NOT_OPEN: 'Open a cashier shift before checking a guest in.',
  ROOM_OCCUPIED: 'Another guest is still using this study room.',
  ROOM_NOT_READY: 'This study room has not been confirmed ready yet.',
  SLOT_CONFLICT: 'The study room is already booked in that interval.',
});

export function bookingRoutes() {
  const router = Router();
  router.get('/', async (req, res) => {
    res.json(
      await listStaffRoomBookings(
        requireToken(req),
        listStaffBookingsQuery.parse(req.query),
      ),
    );
  });
  router.get('/:bookingId', async (req, res) => {
    res.json(
      await staffRoomBookingDetail(
        requireToken(req),
        bookingId.parse(req.params.bookingId),
      ),
    );
  });
  router.post('/', async (req, res) => {
    res
      .status(201)
      .json(
        await createStaffAssistedBooking(
          requireToken(req),
          staffAssistedBooking.parse(req.body),
        ),
      );
  });
  router.post('/:bookingId/cancel', async (req, res) => {
    res.json(
      await cancelStaffRoomBooking(
        requireToken(req),
        bookingId.parse(req.params.bookingId),
        staffBookingCancellation.parse(req.body),
      ),
    );
  });
  router.post('/:bookingId/no-show', async (req, res) => {
    res.json(
      await markStaffRoomBookingNoShow(
        requireToken(req),
        bookingId.parse(req.params.bookingId),
      ),
    );
  });
  router.post('/:bookingId/check-in', async (req, res) => {
    res
      .status(201)
      .json(
        await checkInRoomBooking(
          requireToken(req),
          bookingId.parse(req.params.bookingId),
          bookingCheckIn.parse(req.body),
        ),
      );
  });
  router.use(bookingErrors);
  return router;
}
