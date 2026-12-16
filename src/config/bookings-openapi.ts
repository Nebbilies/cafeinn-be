import { z } from 'zod';
import {
  BOOKING_CODE_PATTERN,
  MAX_BOOKING_CONTACT_NAME_LENGTH,
  MAX_BOOKING_EMAIL_LENGTH,
  MAX_BOOKING_GUEST_COUNT,
  ROOM_BOOKING_CHANNELS,
  ROOM_BOOKING_STATUSES,
} from '../modules/bookings/bookings.constants.ts';
import {
  ROOM_BOOKING_BODY_LIMIT_BYTES,
  ROOM_BOOKING_DELIVERY_STATUSES,
  ROOM_BOOKING_OTP_ATTEMPTS,
  ROOM_BOOKING_OTP_DURATION_MINUTES,
} from '../modules/bookings/bookings.online.constants.ts';
import {
  onlineRoomBooking,
  roomBookingChallengeRequest,
} from '../modules/bookings/bookings.online.schema.ts';
import type {
  RoomBookingChallengeView,
  RoomBookingReceipt,
} from '../modules/bookings/bookings.online.service.ts';
import type { RoomBookingView } from '../modules/bookings/bookings.presenter.ts';
import { staffAssistedBooking } from '../modules/bookings/bookings.schema.ts';
import { roomEstimateOutput } from './rooms-openapi.ts';
import { errorResponses, jsonContent } from './openapi-helpers.ts';

const createdBookingOutput: z.ZodType<RoomBookingView> = z.object({
  id: z.int(),
  bookingCode: z
    .string()
    .regex(BOOKING_CODE_PATTERN)
    .describe('Counter-readable reference derived from the booking ID, for example `DP007`.'),
  roomId: z.int(),
  roomCode: z.string(),
  roomName: z.string(),
  contactName: z.string().max(MAX_BOOKING_CONTACT_NAME_LENGTH),
  phone: z.string().describe('Normalised representative phone used as the guest identity.'),
  email: z.string().max(MAX_BOOKING_EMAIL_LENGTH).nullable(),
  guestCount: z.int().min(1).max(MAX_BOOKING_GUEST_COUNT),
  channel: z.enum(ROOM_BOOKING_CHANNELS),
  status: z.enum(ROOM_BOOKING_STATUSES),
  expectedCheckinAt: z.iso.datetime(),
  expectedCheckoutAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
  estimate: roomEstimateOutput,
  estimateNote: z
    .string()
    .describe('States that the estimate is advisory and the final price is locked at check-in.'),
});

const roomBookingChallengeOutput: z.ZodType<RoomBookingChallengeView> = z.object({
  challenge: z
    .string()
    .describe('Signed, opaque challenge reference: the row ID and its HMAC.'),
  expiresAt: z.iso.datetime().describe('Instant the submitted code stops being accepted.'),
  conditions: z.object({
    holdGraceMinutes: z
      .int()
      .min(0)
      .describe('Minutes after the booked start during which the room stays held.'),
    cancellationDeadlineMinutes: z
      .int()
      .min(0)
      .describe('Minutes before the booked start when customer self-cancellation closes.'),
  }),
});

const roomBookingReceipt: z.ZodType<RoomBookingReceipt> = z.object({
  booking: createdBookingOutput,
  deliveryStatus: z
    .enum(ROOM_BOOKING_DELIVERY_STATUSES)
    .describe('Result of the confirmation email sent after the booking committed.'),
});

const bookingCreateErrorDescriptions: Record<number, string> = {
  400: 'Invalid request body or interval (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: 'Origin rejected, or the staff account holds neither rooms.manage nor sales.manage (FORBIDDEN).',
  404: 'Study room not found or already soft-deleted (ROOM_NOT_FOUND).',
  409: 'Guest count above room capacity (ROOM_CAPACITY_EXCEEDED), effective booking or active rental in the interval (BOOKING_SLOT_TAKEN), the same guest already holds an overlapping booking in any room (CUSTOMER_BOOKING_CONFLICT), or a concurrent booking for the same guest is in progress (BOOKING_CONFLICT).',
  422: 'Study room is not ACTIVE, for example in maintenance (ROOM_UNAVAILABLE).',
  500: 'A stored booking policy value (BOOKING_POLICY_INVALID) or room rounding policy value (ROOM_POLICY_INVALID) is invalid.',
};

export const bookingPaths = {
  '/api/v1/public/room-bookings/verification': {
    post: {
      tags: ['Bookings'],
      summary: 'Request a study-room booking email code',
      description:
        `Requests one six-digit verification code for a study-room booking. The code is bound to the submitted email, hashed with the room-scoped verification key, expires after ${ROOM_BOOKING_OTP_DURATION_MINUTES} minutes, allows ${ROOM_BOOKING_OTP_ATTEMPTS} wrong attempts, and can be re-requested once per minute per address. The response carries the signed challenge reference, its expiry, and the active booking policy: \`conditions.holdGraceMinutes\` is how long the room stays held after the booked start, and \`conditions.cancellationDeadlineMinutes\` is how long before the booked start a customer can still cancel. The code itself only travels by email. Anonymous; a foreign origin is rejected with 403 ORIGIN_REJECTED and requests are rate-limited per caller address.`,
      security: [],
      requestBody: {
        required: true,
        content: jsonContent(roomBookingChallengeRequest, 'input'),
      },
      responses: {
        '202': {
          description:
            'Challenge reference, expiry, and the booking policy the customer must see before confirming.',
          content: jsonContent(roomBookingChallengeOutput),
        },
        ...errorResponses([400, 403, 413, 429, 500, 503], {
          400: 'Invalid email (INVALID_INPUT).',
          403: 'Foreign origin (ORIGIN_REJECTED).',
          413: `REQUEST_TOO_LARGE. Maximum JSON body size is ${ROOM_BOOKING_BODY_LIMIT_BYTES} bytes.`,
          429: 'Too many challenge requests from this caller within the current minute, or a code was issued for this address less than a minute ago (RATE_LIMITED).',
          500: 'A stored booking policy value is invalid (BOOKING_POLICY_INVALID).',
          503: 'Room booking email verification is not configured (ROOM_BOOKING_VERIFICATION_UNAVAILABLE).',
        }),
      },
    },
  },
  '/api/v1/public/room-bookings': {
    post: {
      tags: ['Bookings'],
      summary: 'Create an online study-room booking with a verified email',
      description:
        'Creates one study-room booking after the customer verifies the representative email. The submitted code is consumed in the same transaction that locks the room and the guest identity, re-checks room serviceability, capacity, the effective busy intervals, and the same-guest rule, then inserts the booking as HELD with a BOOKING_CREATED audit entry. A refused creation rolls the consumption back, so the code stays usable. The representative name, phone, and email are required, and the interval follows the same half-hour opening-day rules as the assisted flow. The response carries the derived booking code, the advisory estimate, and `deliveryStatus`, the result of the confirmation email sent after commit (`SENT` or `FAILED`); a failed send never cancels the booking. Anonymous; a foreign origin is rejected with 403 ORIGIN_REJECTED and requests are rate-limited per caller address.',
      security: [],
      requestBody: {
        required: true,
        content: jsonContent(onlineRoomBooking, 'input'),
      },
      responses: {
        '201': {
          description:
            'Created HELD online booking, its derived `bookingCode`, advisory `estimate`, and confirmation `deliveryStatus`.',
          content: jsonContent(roomBookingReceipt),
        },
        ...errorResponses([400, 403, 404, 409, 413, 422, 429, 500, 503], {
          400: 'Invalid request body or interval (INVALID_INPUT), a wrong, used, or attempt-exhausted code (VERIFICATION_INVALID), or an expired code (VERIFICATION_EXPIRED). No booking is created.',
          403: 'Foreign origin (ORIGIN_REJECTED).',
          404: 'Study room not found or already soft-deleted (ROOM_NOT_FOUND).',
          409: 'Guest count above room capacity (ROOM_CAPACITY_EXCEEDED), an effective booking or active rental in the interval (BOOKING_SLOT_TAKEN), the same customer already holds an overlapping booking in any room (CUSTOMER_BOOKING_CONFLICT), or a concurrent booking for the same customer is in progress (BOOKING_CONFLICT).',
          413: `REQUEST_TOO_LARGE. Maximum JSON body size is ${ROOM_BOOKING_BODY_LIMIT_BYTES} bytes.`,
          422: 'Study room is not ACTIVE, for example in maintenance (ROOM_UNAVAILABLE).',
          429: 'Too many booking requests from this caller within the current minute (RATE_LIMITED).',
          500: 'A stored booking policy value (BOOKING_POLICY_INVALID) or room rounding policy value (ROOM_POLICY_INVALID) is invalid.',
          503: 'Room booking email verification is not configured (ROOM_BOOKING_VERIFICATION_UNAVAILABLE).',
        }),
      },
    },
  },
  '/api/v1/bookings': {
    post: {
      tags: ['Bookings'],
      summary: 'Create a staff-assisted study-room booking',
      description:
        'Creates a study-room booking on a guest\'s behalf. The representative name and phone are required; the email is optional because counter and phone guests often have none. The interval is a date plus `HH:MM` boundaries on the fixed Asia/Ho_Chi_Minh offset, aligned to the half-hour grid and inside the 07:00-23:00 opening day; an interval that already started may be recorded, for example for a guest waiting at the counter. The booking starts as HELD and blocks its room until the booked start plus the configured hold grace. Creation locks the target room and the guest identity, re-checks room serviceability, capacity, the effective busy intervals, and the same-guest rule inside one transaction, then writes the booking with a BOOKING_CREATED audit entry naming the acting employee. The response carries the deterministic booking code (DP plus the zero-padded booking ID) and an advisory estimate that applies the room minimum duration as a billing floor; the final price is locked at check-in, never here. Requires rooms.manage or sales.manage.',
      security: [{ staffCookie: [] }],
      requestBody: {
        required: true,
        content: jsonContent(staffAssistedBooking, 'input'),
      },
      responses: {
        '201': {
          description:
            'Created HELD booking with its derived `bookingCode` and advisory `estimate`.',
          content: jsonContent(createdBookingOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 422, 500], bookingCreateErrorDescriptions),
      },
    },
  },
};
