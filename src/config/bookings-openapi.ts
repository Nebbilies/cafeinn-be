import { z } from 'zod';
import {
  BOOKING_CODE_PATTERN,
  MAX_BOOKING_CONTACT_NAME_LENGTH,
  MAX_BOOKING_EMAIL_LENGTH,
  MAX_BOOKING_GUEST_COUNT,
  ROOM_BOOKING_CHANNELS,
  ROOM_BOOKING_STATUSES,
} from '../modules/bookings/bookings.constants.ts';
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
