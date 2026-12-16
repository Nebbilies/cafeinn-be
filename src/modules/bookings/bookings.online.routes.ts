import { Router, type ErrorRequestHandler } from 'express';
import { createErrorHandler } from '../../common/middleware/error-handler.ts';
import { rateLimit } from '../../common/middleware/rate-limit.ts';
import { sendMail } from '../notifications/mail.service.ts';
import { ROOM_BOOKING_REQUESTS_PER_MINUTE } from './bookings.online.constants.ts';
import {
  onlineRoomBooking,
  roomBookingChallengeRequest,
} from './bookings.online.schema.ts';
import {
  createOnlineRoomBooking,
  requestRoomBookingChallenge,
  type RoomBookingMailer,
} from './bookings.online.service.ts';

/** Public booking errors: no session is involved, so only origin, input, and state can fail. */
export const roomBookingOnlineErrorHandler: ErrorRequestHandler = createErrorHandler({
  INVALID_INPUT: 'Check the room, representative contact, guest count, interval, and code.',
  ORIGIN_REJECTED: 'This request came from an untrusted website.',
  REQUEST_TOO_LARGE: 'The request body exceeds the size limit.',
  RATE_LIMITED: 'Wait before trying again.',
  ROOM_NOT_FOUND: 'The study room was not found.',
  ROOM_UNAVAILABLE: 'The study room is unavailable for booking.',
  ROOM_CAPACITY_EXCEEDED: 'The guest count exceeds the study room capacity.',
  BOOKING_SLOT_TAKEN:
    'The study room already has a booking or rental in that interval.',
  CUSTOMER_BOOKING_CONFLICT:
    'You already have an overlapping booking in another study room.',
  BOOKING_CONFLICT:
    'Another booking for this guest is being processed. Reload and retry.',
  VERIFICATION_INVALID:
    'The verification code is wrong, already used, or no longer accepted.',
  VERIFICATION_EXPIRED: 'The verification code has expired. Request a new one.',
  ROOM_BOOKING_VERIFICATION_UNAVAILABLE:
    'Email verification is currently unavailable.',
  BOOKING_POLICY_INVALID: 'The configured booking policy is invalid.',
  ROOM_POLICY_INVALID: 'The configured room pricing policy is invalid.',
});

/**
 * Anonymous study-room booking: request a code for an address, then submit the booking with that
 * code. Both routes enforce the per-address budget; origin, body, and cache rules are applied by
 * the application-level gate so a foreign origin is refused before any handler runs.
 */
export function roomBookingOnlineRoutes(mailer: RoomBookingMailer = sendMail) {
  const router = Router();
  router.post(
    '/verification',
    rateLimit(ROOM_BOOKING_REQUESTS_PER_MINUTE.challenge),
    async (req, res) => {
      res
        .status(202)
        .json(
          await requestRoomBookingChallenge(
            roomBookingChallengeRequest.parse(req.body),
            mailer,
          ),
        );
    },
  );
  router.post('/', rateLimit(ROOM_BOOKING_REQUESTS_PER_MINUTE.create), async (req, res) => {
    res
      .status(201)
      .json(await createOnlineRoomBooking(onlineRoomBooking.parse(req.body), mailer));
  });
  router.use(roomBookingOnlineErrorHandler);
  return router;
}
