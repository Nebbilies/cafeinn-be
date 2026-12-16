import { z } from 'zod';
import { MAX_SIGNED_INT } from '../common/constants/database-limits.constants.ts';
import { paginatedResponse, paginationParameters } from '../common/pagination.ts';
import {
  BOOKING_CODE_PATTERN,
  MAX_BOOKING_CONTACT_NAME_LENGTH,
  MAX_BOOKING_EMAIL_LENGTH,
  MAX_BOOKING_GUEST_COUNT,
  ROOM_BOOKING_CHANNELS,
  ROOM_BOOKING_STATUSES,
} from '../modules/bookings/bookings.constants.ts';
import type { RoomBookingView } from '../modules/bookings/bookings.presenter.ts';
import {
  roomBookingListParameters,
  staffAssistedBooking,
} from '../modules/bookings/bookings.schema.ts';
import { roomEstimateOutput } from './rooms-openapi.ts';
import { errorResponses, jsonContent } from './openapi-helpers.ts';

/** The staff calendar shape served by the list and detail endpoints. */
const bookingCalendarOutput = z.object({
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
});

const createdBookingOutput: z.ZodType<RoomBookingView> =
  bookingCalendarOutput.extend({
    estimate: roomEstimateOutput,
    estimateNote: z
      .string()
      .describe('States that the estimate is advisory and the final price is locked at check-in.'),
  });

const bookingPageOutput = paginatedResponse(bookingCalendarOutput);

const bookingListQueryDescriptions: Record<string, string> = {
  page: 'One-based page number.',
  pageSize: 'Number of bookings per page.',
  roomId: 'Only bookings that occupy this study room.',
  status: 'Only bookings in this lifecycle state (HELD, CHECKED_IN, CANCELLED, or NO_SHOW).',
  fromDate:
    'First Asia/Ho_Chi_Minh opening day to list. A booking matches when its stay overlaps the range, so a stay that ends on this day is included. Supply the boundary alone for an open-ended range.',
  toDate:
    'Last Asia/Ho_Chi_Minh opening day to list. Must not be earlier than `fromDate`; supply it alone for an open-ended range.',
};

function queryParameters(
  fields: Record<string, z.ZodType>,
  descriptions: Record<string, string>,
) {
  return Object.entries(fields).map(([name, schema]) => ({
    in: 'query',
    name,
    required: false,
    description: descriptions[name],
    schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' }),
  }));
}

const bookingIdParameter = {
  in: 'path',
  name: 'bookingId',
  required: true,
  description: 'Booking ID. The counter-readable code is derived from it.',
  schema: { type: 'integer', minimum: 1, maximum: MAX_SIGNED_INT },
};

const bookingListErrorDescriptions: Record<number, string> = {
  400: 'Invalid, reversed, or unknown query parameter (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: 'The staff account holds neither rooms.manage nor sales.manage (FORBIDDEN).',
};

const bookingDetailErrorDescriptions: Record<number, string> = {
  400: 'Invalid booking identifier (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: 'The staff account holds neither rooms.manage nor sales.manage (FORBIDDEN).',
  404: 'Booking not found (BOOKING_NOT_FOUND).',
};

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
    get: {
      tags: ['Bookings'],
      summary: 'List study-room bookings for staff',
      description:
        'Returns the internal study-room calendar one page at a time, ordered by booked start ascending with the booking ID as the unique tie-breaker. Filters compose before paging: `roomId` narrows to one room, `status` to one lifecycle state, and `fromDate`/`toDate` keep the bookings whose stay overlaps those Asia/Ho_Chi_Minh opening days. Each date boundary is optional and an open-ended range is valid. The count and the page rows are read in one RepeatableRead transaction, so `totalItems` and the page always come from the same snapshot, and a page past the end returns empty `items` with the actual filtered totals. The response carries each booking\'s representative name, phone, and email because it is served only to callers holding rooms.manage or sales.manage; no public endpoint reuses this shape. Requires rooms.manage or sales.manage.',
      security: [{ staffCookie: [] }],
      parameters: queryParameters(
        { ...paginationParameters, ...roomBookingListParameters },
        bookingListQueryDescriptions,
      ),
      responses: {
        '200': {
          description:
            'Paginated staff calendar with the representative contact and occupying room of each booking.',
          content: jsonContent(bookingPageOutput),
        },
        ...errorResponses([400, 401, 403], bookingListErrorDescriptions),
      },
    },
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
  '/api/v1/bookings/{bookingId}': {
    get: {
      tags: ['Bookings'],
      summary: 'Get one study-room booking for staff',
      description:
        'Returns one booking from the internal study-room calendar with its representative name, phone, and email, its lifecycle state, its stay, and the room it occupies. Authorization runs before the read, so an unauthorized caller cannot probe booking IDs. Requires rooms.manage or sales.manage; no public endpoint reuses this shape.',
      security: [{ staffCookie: [] }],
      parameters: [bookingIdParameter],
      responses: {
        '200': {
          description: 'Booking detail with the representative contact and occupying room.',
          content: jsonContent(bookingCalendarOutput),
        },
        ...errorResponses([400, 401, 403, 404], bookingDetailErrorDescriptions),
      },
    },
  },
};
