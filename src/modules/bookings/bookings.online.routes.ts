import { Router, type ErrorRequestHandler } from 'express';
import { DEFAULT_ROOM_BOOKING_HORIZON_DAYS } from '../../config/env.ts';
import { createErrorHandler } from '../../common/middleware/error-handler.ts';
import { rateLimit } from '../../common/middleware/rate-limit.ts';
import { sendMail } from '../notifications/mail.service.ts';
import { ROOM_BOOKING_REQUESTS_PER_MINUTE } from './bookings.online.constants.ts';
import {
  roomBookingCancellation,
  roomBookingManagementConfirmation,
} from './bookings.customer.schema.ts';
import {
  cancelVerifiedRoomBooking,
  confirmRoomBookingManagement,
  lookupVerifiedRoomBookings,
} from './bookings.customer.service.ts';
import {
  onlineRoomBooking,
  roomBookingChallengeRequest,
} from './bookings.online.schema.ts';
import {
  createOnlineRoomBooking,
  requestRoomBookingChallenge,
  type RoomBookingMailer,
} from './bookings.online.service.ts';
import { verifiedRoomBookingEmail } from './bookings.online.verification.ts';

/** Public booking errors: no session is involved, so only origin, input, and state can fail. */
export const roomBookingOnlineErrorHandler: ErrorRequestHandler = createErrorHandler({
  INVALID_INPUT: 'Check the room, representative contact, guest count, interval, and code.',
  ORIGIN_REJECTED: 'This request came from an untrusted website.',
  REQUEST_TOO_LARGE: 'The request body exceeds the size limit.',
  RATE_LIMITED: 'Wait before trying again.',
  EMAIL_SEND_FAILED: 'Unable to send the verification email. Wait a minute and try again.',
  ROOM_NOT_FOUND: 'The study room was not found.',
  ROOM_UNAVAILABLE: 'The study room is unavailable for booking.',
  ROOM_CAPACITY_EXCEEDED: 'The guest count exceeds the study room capacity.',
  BOOKING_SLOT_TAKEN:
    'The study room already has a booking or rental in that interval.',
  CUSTOMER_BOOKING_CONFLICT:
    'You already have an overlapping study-room booking in that interval.',
  BOOKING_CONFLICT:
    'Booking is busy. Try again shortly.',
  VERIFICATION_INVALID:
    'The verification code is wrong, already used, or no longer accepted.',
  VERIFICATION_EXPIRED: 'The verification code has expired. Request a new one.',
  BOOKING_ACCESS_REQUIRED: 'Verify your booking email to continue.',
  BOOKING_NOT_FOUND: 'The room booking was not found.',
  BOOKING_NOT_CANCELLABLE: 'This booking can no longer be cancelled.',
  ROOM_BOOKING_VERIFICATION_UNAVAILABLE:
    'Email verification is currently unavailable.',
  BOOKING_POLICY_INVALID: 'The configured booking policy is invalid.',
  ROOM_POLICY_INVALID: 'The configured room pricing policy is invalid.',
});

/** Public booking settings: the confirmation mailer and the advertised booking horizon. */
export type RoomBookingOnlineSettings = {
  mailer?: RoomBookingMailer;
  bookingHorizonDays?: number;
};

/**
 * Anonymous study-room booking: request a code for an address, then submit the booking with that
 * code. Both routes enforce the per-address budget; origin, body, and cache rules are applied by
 * the application-level gate so a foreign origin is refused before any handler runs. Creation
 * accepts only the advertised booking horizon: today through `bookingHorizonDays - 1` days ahead.
 */
export function roomBookingOnlineRoutes({
  mailer = sendMail,
  bookingHorizonDays = DEFAULT_ROOM_BOOKING_HORIZON_DAYS,
}: RoomBookingOnlineSettings = {}) {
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
      .json(
        await createOnlineRoomBooking(
          onlineRoomBooking.parse(req.body),
          bookingHorizonDays,
          mailer,
        ),
      );
  });
  router.post(
    '/management',
    rateLimit(ROOM_BOOKING_REQUESTS_PER_MINUTE.management),
    async (req, res) => {
      res.json(
        await confirmRoomBookingManagement(
          roomBookingManagementConfirmation.parse(req.body),
        ),
      );
    },
  );
  router.post(
    '/lookup',
    rateLimit(ROOM_BOOKING_REQUESTS_PER_MINUTE.lookup),
    async (req, res) => {
      res.json(
        await lookupVerifiedRoomBookings(
          verifiedRoomBookingEmail(req.headers.authorization),
        ),
      );
    },
  );
  router.post(
    '/cancel',
    rateLimit(ROOM_BOOKING_REQUESTS_PER_MINUTE.cancel),
    async (req, res) => {
      res.json(
        await cancelVerifiedRoomBooking(
          verifiedRoomBookingEmail(req.headers.authorization),
          roomBookingCancellation.parse(req.body),
        ),
      );
    },
  );
  router.use(roomBookingOnlineErrorHandler);
  return router;
}
