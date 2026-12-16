import { Router } from 'express';
import { createErrorHandler } from '../../common/middleware/error-handler.ts';
import { requireToken } from '../auth/auth-cookie.ts';
import { staffAssistedBooking } from './bookings.schema.ts';
import { createStaffAssistedBooking } from './bookings.service.ts';

const bookingErrors = createErrorHandler({
  INVALID_INPUT: 'Check the room, representative contact, guest count, and interval.',
  SESSION_REQUIRED: 'Sign in as staff to create a room booking.',
  FORBIDDEN:
    'Your staff account does not have rooms.manage or sales.manage permission.',
  ROOM_NOT_FOUND: 'The study room was not found.',
  ROOM_UNAVAILABLE: 'The study room is unavailable for booking.',
  ROOM_CAPACITY_EXCEEDED: 'The guest count exceeds the study room capacity.',
  BOOKING_SLOT_TAKEN:
    'The study room already has a booking or rental in that interval.',
  CUSTOMER_BOOKING_CONFLICT:
    'The guest already has an overlapping booking in another study room.',
  BOOKING_CONFLICT:
    'Another booking for this guest is being processed. Reload and retry.',
  BOOKING_POLICY_INVALID: 'The configured booking policy is invalid.',
  ROOM_POLICY_INVALID: 'The configured room pricing policy is invalid.',
});

export function bookingRoutes() {
  const router = Router();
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
  router.use(bookingErrors);
  return router;
}
