import { z } from 'zod';
import {
  paginatedResponse,
  paginationParameters,
} from '../common/pagination.ts';
import { calendarDate } from '../common/schemas/calendar-date.schema.ts';
import { BOOKING_CODE_PATTERN } from '../modules/bookings/bookings.constants.ts';
import {
  MAX_DURATION_MINUTES,
  MAX_HOURLY_RATE,
  MAX_ROOM_AMENITIES_LENGTH,
  MAX_ROOM_CAPACITY,
  MAX_ROOM_ID,
  MIN_DURATION_MINUTES,
  MIN_HOURLY_RATE,
  MIN_ROOM_CAPACITY,
  ROOM_AVAILABILITY_TIME_ZONE,
  ROOM_BUSY_INTERVAL_STATUSES,
  ROOM_STATUSES,
  ROOMS_MANAGE_PERMISSION,
} from '../modules/rooms/rooms.constants.ts';
import {
  ROOM_DAY_END_TIME,
  ROOM_DAY_SLOT_COUNT,
  ROOM_DAY_START_TIME,
  ROOM_SLOT_MINUTES,
} from '../modules/rooms/rooms-calendar.ts';
import {
  createStudyRoom,
  enterMaintenanceBody,
  patchStudyRoom,
  roomAvailabilityParameters,
  roomListParameters,
} from '../modules/rooms/rooms.schema.ts';

const roomOutput = z.object({
  id: z.int(),
  code: z.string(),
  name: z.string(),
  capacity: z.int().min(MIN_ROOM_CAPACITY).max(MAX_ROOM_CAPACITY),
  hourlyRate: z.int().min(MIN_HOURLY_RATE).max(MAX_HOURLY_RATE),
  minimumDurationMinutes: z
    .int()
    .min(MIN_DURATION_MINUTES)
    .max(MAX_DURATION_MINUTES),
  amenities: z.string().max(MAX_ROOM_AMENITIES_LENGTH).nullable(),
  status: z.enum(ROOM_STATUSES),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

const maintenanceImpactOutput = z.object({
  room: z.object({
    id: z.int(),
    code: z.string(),
    name: z.string(),
    status: z.enum(ROOM_STATUSES),
  }),
  bookings: z.array(
    z.object({
      id: z.int(),
      contactName: z.string(),
      guestCount: z.int().min(1).max(MAX_ROOM_CAPACITY),
      manualContactPhone: z.string().nullable(),
      expectedCheckinAt: z.iso.datetime(),
      expectedCheckoutAt: z.iso.datetime(),
    }),
  ),
  rentals: z.array(
    z.object({
      id: z.int(),
      contactName: z.string(),
      guestCount: z.int().min(1).max(MAX_ROOM_CAPACITY),
      checkedInAt: z.iso.datetime(),
      expectedCheckoutAt: z.iso.datetime(),
    }),
  ),
});

const manualContact = z.object({
  bookingId: z.int(),
  contactName: z.string(),
  phone: z.string(),
});

const enterMaintenanceOutput = z.object({
  manualContacts: z.array(z.discriminatedUnion('action', [
    manualContact.extend({ action: z.literal('CANCEL') }),
    manualContact.extend({ action: z.literal('TRANSFER'), targetRoomId: z.int() }),
  ])),
});

const roomDaySlotOutput = z.object({
  startTime: z.string(),
  endTime: z.string(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  available: z.boolean(),
});

const roomAvailabilityWindowOutput = z.object({
  startTime: z.string(),
  endTime: z.string(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
});

export const roomEstimateOutput = z.object({
  amount: z.int().min(0),
  billableMinutes: z.int().min(0),
  roundingMinutes: z.int().min(MIN_DURATION_MINUTES).max(MAX_DURATION_MINUTES),
  minimumDurationMinutes: z
    .int()
    .min(MIN_DURATION_MINUTES)
    .max(MAX_DURATION_MINUTES),
  estimated: z.literal(true),
});

const publicRoomAvailabilityOutput = z.object({
  id: z.int(),
  code: z.string(),
  name: z.string(),
  capacity: z.int().min(MIN_ROOM_CAPACITY).max(MAX_ROOM_CAPACITY),
  hourlyRate: z.int().min(MIN_HOURLY_RATE).max(MAX_HOURLY_RATE),
  minimumDurationMinutes: z
    .int()
    .min(MIN_DURATION_MINUTES)
    .max(MAX_DURATION_MINUTES),
  amenities: z.string().max(MAX_ROOM_AMENITIES_LENGTH).nullable(),
  roundingMinutes: z.int().min(MIN_DURATION_MINUTES).max(MAX_DURATION_MINUTES),
  slots: z.array(roomDaySlotOutput).length(ROOM_DAY_SLOT_COUNT),
  estimate: roomEstimateOutput.nullable(),
});

const staffRoomBusyIntervalOutput = z.object({
  kind: z.enum(['BOOKING', 'RENTAL']),
  status: z.enum(ROOM_BUSY_INTERVAL_STATUSES),
  bookingId: z.int().optional(),
  bookingCode: z
    .string()
    .regex(BOOKING_CODE_PATTERN)
    .optional()
    .describe('Counter-readable stay reference of `bookingId`, for example `DP007`.'),
  rentalId: z.int().optional(),
  startsAt: z.iso.datetime(),
  endsAt: z.iso.datetime(),
  contactName: z.string().nullable(),
  phone: z.string().nullable(),
});

const staffRoomAvailabilityOutput = publicRoomAvailabilityOutput.extend({
  busyIntervals: z.array(staffRoomBusyIntervalOutput),
});

const roomBookingWindowOutput = z.object({
  firstDate: calendarDate,
  lastDate: calendarDate,
});

const roomAvailabilityEnvelopeFields = {
  date: calendarDate,
  timeZone: z.literal(ROOM_AVAILABILITY_TIME_ZONE),
  opensAt: z.literal(ROOM_DAY_START_TIME),
  closesAt: z.literal(ROOM_DAY_END_TIME),
  slotMinutes: z.literal(ROOM_SLOT_MINUTES),
  bookingWindow: roomBookingWindowOutput,
  window: roomAvailabilityWindowOutput.nullable(),
  advisoryNote: z.string(),
  emptyMessage: z.string().nullable(),
};

const publicRoomAvailabilityEnvelope = paginatedResponse(
  publicRoomAvailabilityOutput,
).extend(roomAvailabilityEnvelopeFields);

const staffRoomAvailabilityEnvelope = paginatedResponse(
  staffRoomAvailabilityOutput,
).extend(roomAvailabilityEnvelopeFields);

const error = z.object({
  error: z.object({ code: z.string(), message: z.string() }),
});

const roomListQueryDescriptions = {
  page: 'One-based page number.',
  pageSize: 'Number of study rooms per page.',
  search: 'Partial study-room code or name.',
  status: 'Filter by room status (ACTIVE or MAINTENANCE).',
  sort: 'Sort by ID, code, name, or hourly rate. Equal values are ordered by ascending room ID.',
};

const roomAvailabilityQueryDescriptions = {
  page: 'One-based page number.',
  pageSize: 'Number of study rooms per page.',
  date: 'Opening day (YYYY-MM-DD) in Asia/Ho_Chi_Minh. Past dates are rejected.',
  guestCount: 'Number of guests the room must seat (1-255).',
  startTime:
    'Optional window start (HH:MM) in Asia/Ho_Chi_Minh. Supply both times or neither, align to :00 or :30, and keep 07:00 <= start < end <= 23:00. Today it must not be in the past.',
  endTime:
    'Optional window end (HH:MM) in Asia/Ho_Chi_Minh. Supply both times or neither, align to :00 or :30, and keep 07:00 <= start < end <= 23:00.',
  amenities:
    'Optional comma-separated amenity terms. Each term is trimmed and non-empty, at most 10 terms of at most 50 characters are accepted, and repeated terms match once. A room matches only when its amenities contain every term, case-insensitively; a room without amenities never matches.',
  sort: 'Sort by code, capacity, or hourly rate. Equal values are ordered by ascending room ID.',
};

/** The staff calendar also reviews past opening days and past window starts. */
const staffRoomAvailabilityQueryDescriptions = {
  ...roomAvailabilityQueryDescriptions,
  date: 'Opening day (YYYY-MM-DD) in Asia/Ho_Chi_Minh. Past dates are allowed for staff review.',
  startTime:
    'Optional window start (HH:MM) in Asia/Ho_Chi_Minh. Supply both times or neither, align to :00 or :30, and keep 07:00 <= start < end <= 23:00. Past start times are allowed for staff review.',
};

function content(schema: z.ZodType, io: 'input' | 'output' = 'output') {
  return {
    'application/json': {
      schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io }),
    },
  };
}

function queryParameters(
  fields: Record<string, z.ZodType>,
  descriptions: Record<string, string>,
  requiredNames: readonly string[] = [],
) {
  return Object.entries(fields).map(([name, schema]) => ({
    in: 'query',
    name,
    required: requiredNames.includes(name),
    description: descriptions[name],
    schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' }),
  }));
}

const roomIdParameter = {
  in: 'path',
  name: 'id',
  required: true,
  description: 'Study room ID.',
  schema: { type: 'integer', minimum: 1, maximum: MAX_ROOM_ID },
};

const roomListErrorDescriptions: Record<number, string> = {
  400: 'Invalid query parameters (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
};

const roomCreateErrorDescriptions: Record<number, string> = {
  400: 'Invalid request body (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: `Origin rejected or missing ${ROOMS_MANAGE_PERMISSION} permission (FORBIDDEN).`,
  409: 'Duplicate room code across live and soft-deleted rooms (ROOM_CODE_EXISTS).',
};

const roomDetailErrorDescriptions: Record<number, string> = {
  400: 'Invalid room identifier (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  404: 'Study room not found (ROOM_NOT_FOUND).',
};

const roomPatchErrorDescriptions: Record<number, string> = {
  400: 'Invalid room identifier or request body (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: `Origin rejected or missing ${ROOMS_MANAGE_PERMISSION} permission (FORBIDDEN).`,
  404: 'Study room not found (ROOM_NOT_FOUND).',
  409: 'Duplicate room code (ROOM_CODE_EXISTS).',
};

const roomDeleteErrorDescriptions: Record<number, string> = {
  400: 'Invalid room identifier (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: `Origin rejected or missing ${ROOMS_MANAGE_PERMISSION} permission (FORBIDDEN).`,
  404: 'Study room not found (ROOM_NOT_FOUND).',
  409: 'Active rental (ROOM_IN_USE), future booking (ROOM_HAS_FUTURE_BOOKING), outstanding rental charge (ROOM_HAS_OUTSTANDING_CHARGE), or rental history (ROOM_HAS_RENTAL_HISTORY).',
};

const maintenanceImpactErrorDescriptions: Record<number, string> = {
  400: 'Invalid room identifier or unexpected query parameter (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: `Missing ${ROOMS_MANAGE_PERMISSION} permission (FORBIDDEN).`,
  404: 'Study room not found (ROOM_NOT_FOUND).',
  500: 'A stored booking policy value is invalid (BOOKING_POLICY_INVALID).',
};

const enterMaintenanceErrorDescriptions: Record<number, string> = {
  400: 'Invalid room identifier or resolutions (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: `Origin rejected or missing ${ROOMS_MANAGE_PERMISSION} permission (FORBIDDEN).`,
  404: 'Study room not found (ROOM_NOT_FOUND).',
  409: 'Room already in maintenance (ROOM_ALREADY_IN_MAINTENANCE), resolution set out of sync (ROOM_MAINTENANCE_PLAN_CHANGED), active rental or unclosed checked-in booking (ROOM_IN_USE), booking no longer resolvable (BOOKING_NOT_RESOLVABLE), target room capacity exceeded (ROOM_CAPACITY_EXCEEDED), or target slot conflict (BOOKING_SLOT_TAKEN).',
  422: 'Target study room is missing, deleted, or in maintenance (ROOM_UNAVAILABLE).',
  500: 'A stored booking policy value is invalid (BOOKING_POLICY_INVALID).',
};

const exitMaintenanceErrorDescriptions: Record<number, string> = {
  400: 'Invalid room identifier (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: `Origin rejected or missing ${ROOMS_MANAGE_PERMISSION} permission (FORBIDDEN).`,
  404: 'Study room not found (ROOM_NOT_FOUND).',
  409: 'Room is not in maintenance (ROOM_NOT_IN_MAINTENANCE).',
};

const publicRoomAvailabilityErrorDescriptions: Record<number, string> = {
  400: 'Missing, malformed, past, partial, unaligned, reversed, out-of-hours, or out-of-range query parameter, or an unknown query parameter (INVALID_INPUT).',
  429: 'Too many anonymous availability requests from this caller within the current minute (RATE_LIMITED).',
  500: 'A stored room rounding policy value (ROOM_POLICY_INVALID) or booking policy value (BOOKING_POLICY_INVALID) is invalid.',
};

const staffRoomAvailabilityErrorDescriptions: Record<number, string> = {
  ...publicRoomAvailabilityErrorDescriptions,
  400: 'Missing, malformed, partial, unaligned, reversed, out-of-hours, or out-of-range query parameter, or an unknown query parameter (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: `Missing ${ROOMS_MANAGE_PERMISSION} or sales.manage permission (FORBIDDEN).`,
  429: 'Too many staff availability reads from this caller within the current minute (RATE_LIMITED).',
};

const roomErrorExamples: Record<number, { error: { code: string; message: string } }> = {
  400: { error: { code: 'INVALID_INPUT', message: 'INVALID_INPUT' } },
  401: { error: { code: 'SESSION_REQUIRED', message: 'SESSION_REQUIRED' } },
  403: { error: { code: 'FORBIDDEN', message: 'FORBIDDEN' } },
  404: { error: { code: 'ROOM_NOT_FOUND', message: 'ROOM_NOT_FOUND' } },
  409: { error: { code: 'ROOM_CODE_EXISTS', message: 'ROOM_CODE_EXISTS' } },
  422: { error: { code: 'ROOM_UNAVAILABLE', message: 'ROOM_UNAVAILABLE' } },
  429: { error: { code: 'RATE_LIMITED', message: 'RATE_LIMITED' } },
};

function errorResponses(
  codes: readonly number[],
  descriptions: Record<number, string>,
  exampleOverrides: Record<number, { error: { code: string; message: string } }> = {},
) {
  return Object.fromEntries(
    codes.map((code) => [
      String(code),
      {
        description: descriptions[code] ?? 'Request error.',
        content: {
          'application/json': {
            schema: z.toJSONSchema(error, { target: 'openapi-3.0', io: 'output' }),
            example: exampleOverrides[code] ?? roomErrorExamples[code],
          },
        },
      },
    ]),
  );
}

export const roomPaths = {
  '/api/v1/public/rooms/availability': {
    get: {
      tags: ['Rooms'],
      summary: 'List study-room availability',
      description:
        'Returns one page of active study rooms that seat the party for the requested Asia/Ho_Chi_Minh opening day, each with its 32 half-hour availability cells from 07:00 to 23:00. The envelope echoes the opening hours (`opensAt`, `closesAt`), the slot width in minutes (`slotMinutes`), and the booking horizon (`bookingWindow`) as Asia/Ho_Chi_Minh dates from today through the last bookable day. A held booking blocks its room until the booked start plus the configured hold grace (`bookings.hold_grace_minutes`, 45 minutes by default); a hold past that instant no longer blocks even before its status changes. Anonymous callers are allowed, the response is private and must not be stored, and availability is confirmed only when a booking is created. Occupant contacts and booking or rental identifiers never appear. Requests are rate-limited per caller address and return 429 RATE_LIMITED once the anonymous budget for the current minute is exhausted.',
      security: [],
      parameters: queryParameters(
        { ...paginationParameters, ...roomAvailabilityParameters },
        roomAvailabilityQueryDescriptions,
        ['date', 'guestCount'],
      ),
      responses: {
        '200': {
          description:
            'Paginated study-room availability calendar. `emptyMessage` asks the caller to adjust filters when no room matches.',
          content: content(publicRoomAvailabilityEnvelope),
        },
        ...errorResponses([400, 429, 500], publicRoomAvailabilityErrorDescriptions, {
          500: {
            error: {
              code: 'ROOM_POLICY_INVALID',
              message: 'ROOM_POLICY_INVALID',
            },
          },
        }),
      },
    },
  },
  '/api/v1/rooms/availability': {
    get: {
      tags: ['Rooms'],
      summary: 'List study-room availability for staff',
      description: `Returns the same availability calendar as the public lookup for counter and assisted-booking use: one page of active study rooms that seat the party for the requested Asia/Ho_Chi_Minh opening day, each with its 32 half-hour cells from 07:00 to 23:00, plus the same opening hours, slot width, and booking horizon in the envelope. Past opening days and past window starts are accepted for review. A held booking blocks its room only until the booked start plus the configured hold grace. Requires ${ROOMS_MANAGE_PERMISSION} or sales.manage. Each room adds \`busyIntervals\` with the occupying stays: held bookings, checked-in stays, and active rentals. Each interval carries \`status\` (HELD or IN_USE); a stay that came from a booking also carries \`bookingId\` with its counter-readable \`bookingCode\` (DP plus the zero-padded booking ID). Intervals are ordered by start time then stay ID. A checked-in booking with an active rental appears once, as the rental. Walk-in rentals without their own contact fall back to the linked booking contact. The response is private and must not be stored, and availability is confirmed only when a booking is created. Requests are rate-limited per caller address on a separate staff budget and return 429 RATE_LIMITED once the budget for the current minute is exhausted.`,
      security: [{ staffCookie: [] }],
      parameters: queryParameters(
        { ...paginationParameters, ...roomAvailabilityParameters },
        staffRoomAvailabilityQueryDescriptions,
        ['date', 'guestCount'],
      ),
      responses: {
        '200': {
          description:
            'Paginated study-room availability calendar with occupying stays, their `status`, and their representative contacts. `emptyMessage` asks the caller to adjust filters when no room matches.',
          content: content(staffRoomAvailabilityEnvelope),
        },
        ...errorResponses([400, 401, 403, 429, 500], staffRoomAvailabilityErrorDescriptions, {
          500: {
            error: {
              code: 'ROOM_POLICY_INVALID',
              message: 'ROOM_POLICY_INVALID',
            },
          },
        }),
      },
    },
  },
  '/api/v1/rooms': {
    get: {
      tags: ['Rooms'],
      summary: 'List study rooms',
      description:
        'Returns paginated live study rooms with optional code-or-name search, status filter, and allowlisted sorting. Accessible to any authenticated staff member.',
      security: [{ staffCookie: [] }],
      parameters: queryParameters(
        { ...paginationParameters, ...roomListParameters },
        roomListQueryDescriptions,
      ),
      responses: {
        '200': {
          description: 'Paginated study-room directory.',
          content: content(paginatedResponse(roomOutput)),
        },
        ...errorResponses([400, 401], roomListErrorDescriptions),
      },
    },
    post: {
      tags: ['Rooms'],
      summary: 'Create study room',
      description: `Creates a study room with a unique code across live and soft-deleted rooms and optional amenities. Requires ${ROOMS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      requestBody: {
        required: true,
        content: content(createStudyRoom, 'input'),
      },
      responses: {
        '201': {
          description: 'Created study room.',
          content: content(roomOutput),
        },
        ...errorResponses([400, 401, 403, 409], roomCreateErrorDescriptions),
      },
    },
  },
  '/api/v1/rooms/{id}': {
    get: {
      tags: ['Rooms'],
      summary: 'Get study room detail',
      description:
        'Returns one live study room with its current rate, minimum duration, amenities, and status. Accessible to any authenticated staff member.',
      security: [{ staffCookie: [] }],
      parameters: [roomIdParameter],
      responses: {
        '200': {
          description: 'Study room detail.',
          content: content(roomOutput),
        },
        ...errorResponses([400, 401, 404], roomDetailErrorDescriptions),
      },
    },
    patch: {
      tags: ['Rooms'],
      summary: 'Update study room',
      description: `Updates code, name, capacity, hourly rate, minimum duration, or amenities. An empty or null amenities value clears it. Status changes require the maintenance endpoints. Never rewrites rental snapshots. Requires ${ROOMS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [roomIdParameter],
      requestBody: {
        required: true,
        content: content(patchStudyRoom.meta({ minProperties: 1 }), 'input'),
      },
      responses: {
        '200': {
          description: 'Updated study room.',
          content: content(roomOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409], roomPatchErrorDescriptions),
      },
    },
    delete: {
      tags: ['Rooms'],
      summary: 'Soft-delete study room',
      description: `Soft-deletes a study room and sets its status to MAINTENANCE while reserving its code and preserving history. Refused when future bookings, active rentals, outstanding rental charges, or any rental history exist. Requires ${ROOMS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [roomIdParameter],
      responses: {
        '204': { description: 'Study room soft-deleted.' },
        ...errorResponses([400, 401, 403, 404, 409], roomDeleteErrorDescriptions, {
          409: { error: { code: 'ROOM_HAS_FUTURE_BOOKING', message: 'ROOM_HAS_FUTURE_BOOKING' } },
        }),
      },
    },
  },
  '/api/v1/rooms/{id}/maintenance-impact': {
    get: {
      tags: ['Rooms'],
      summary: 'Preview room maintenance impact',
      description: `Lists HELD bookings that still hold the room: the scheduled checkout has not passed and the booked start plus the configured hold grace lies in the future. Active rentals for immediate maintenance are listed beside them. Affected bookings without an email include a manual contact phone. Requires ${ROOMS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [roomIdParameter],
      responses: {
        '200': {
          description: 'Affected bookings and active rentals.',
          content: content(maintenanceImpactOutput),
        },
        ...errorResponses([400, 401, 403, 404], maintenanceImpactErrorDescriptions, {
          500: { error: { code: 'BOOKING_POLICY_INVALID', message: 'BOOKING_POLICY_INVALID' } },
        }),
      },
    },
  },
  '/api/v1/rooms/{id}/enter-maintenance': {
    post: {
      tags: ['Rooms'],
      summary: 'Enter study room maintenance',
      description: `Closes the room immediately until an Admin reopens it. Requires one TRANSFER or CANCEL resolution per HELD booking that still holds the room: the scheduled checkout has not passed and the booked start plus the configured hold grace lies in the future. Active rentals and unclosed check-ins block the operation. Customer emails are sent after commit. Delivery failures are logged and leave the committed result intact. The 200 response lists bookings without an email for manual contact. Requires ${ROOMS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [roomIdParameter],
      requestBody: {
        required: true,
        content: content(enterMaintenanceBody, 'input'),
      },
      responses: {
        '200': {
          description: 'Room moved to MAINTENANCE. Call the customers listed in manualContacts.',
          content: {
            'application/json': {
              ...content(enterMaintenanceOutput)['application/json'],
              example: {
                manualContacts: [
                  { bookingId: 12, contactName: 'Nguyen An', phone: '0900000012', action: 'CANCEL' },
                  { bookingId: 13, contactName: 'Tran Binh', phone: '0900000013', action: 'TRANSFER', targetRoomId: 2 },
                ],
              },
            },
          },
        },
        ...errorResponses([400, 401, 403, 404, 409, 422], enterMaintenanceErrorDescriptions, {
          409: { error: { code: 'ROOM_MAINTENANCE_PLAN_CHANGED', message: 'ROOM_MAINTENANCE_PLAN_CHANGED' } },
          500: { error: { code: 'BOOKING_POLICY_INVALID', message: 'BOOKING_POLICY_INVALID' } },
        }),
      },
    },
  },
  '/api/v1/rooms/{id}/exit-maintenance': {
    post: {
      tags: ['Rooms'],
      summary: 'Exit study room maintenance',
      description: `Returns a study room from MAINTENANCE to ACTIVE without altering bookings or rentals. Requires ${ROOMS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [roomIdParameter],
      responses: {
        '204': { description: 'Room returned to ACTIVE.' },
        ...errorResponses([400, 401, 403, 404, 409], exitMaintenanceErrorDescriptions, {
          409: { error: { code: 'ROOM_NOT_IN_MAINTENANCE', message: 'ROOM_NOT_IN_MAINTENANCE' } },
        }),
      },
    },
  },
};
