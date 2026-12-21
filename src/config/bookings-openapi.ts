import { z } from 'zod';
import { MAX_SIGNED_INT } from '../common/constants/database-limits.constants.ts';
import { paginatedResponse, paginationParameters } from '../common/pagination.ts';
import {
  BOOKING_CODE_PATTERN,
  BOOKING_STAFF_ACTIONS,
  MAX_BOOKING_CONTACT_NAME_LENGTH,
  MAX_BOOKING_EMAIL_LENGTH,
  MAX_BOOKING_GUEST_COUNT,
  ROOM_BOOKING_CHANNELS,
  ROOM_BOOKING_STATUSES,
} from '../modules/bookings/bookings.constants.ts';
import {
  roomBookingCancellation,
  roomBookingManagementConfirmation,
} from '../modules/bookings/bookings.customer.schema.ts';
import type {
  RoomBookingAccess,
  RoomBookingCustomerLookup,
} from '../modules/bookings/bookings.customer.service.ts';
import {
  ROOM_BOOKING_BODY_LIMIT_BYTES,
  ROOM_BOOKING_DELIVERY_STATUSES,
  ROOM_BOOKING_MANAGEMENT_DURATION_MINUTES,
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
import type {
  OnlineRoomBookingView,
  RoomBookingView,
} from '../modules/bookings/bookings.presenter.ts';
import {
  roomBookingListParameters,
  staffAssistedBooking,
  staffBookingCancellation,
} from '../modules/bookings/bookings.schema.ts';
import {
  BOOKING_CHECK_IN_BLOCKERS,
  ROOM_RENTAL_STATUSES,
} from '../modules/rentals/rentals.constants.ts';
import { bookingCheckIn } from '../modules/rentals/rentals.check-in.schema.ts';
import { roomEstimateOutput } from './rooms-openapi.ts';
import {
  errorResponses,
  jsonContent,
  queryParameters,
} from './openapi-helpers.ts';
import { roomRentalOutput } from './rentals-openapi.ts';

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
  allowedActions: z
    .array(z.enum(BOOKING_STAFF_ACTIONS))
    .describe(
      'Staff actions the server would accept right now. `CHECK_IN` needs a HELD booking inside its check-in window with nothing blocking the room; `CANCEL` needs a HELD booking; `MARK_NO_SHOW` needs a HELD booking whose start plus the configured hold grace has elapsed. The frontend never derives eligibility itself.',
    ),
  checkInBlocker: z
    .enum(BOOKING_CHECK_IN_BLOCKERS)
    .nullable()
    .describe(
      'Why a HELD booking cannot be checked in now, in priority order: `TOO_EARLY` before the check-in window, then `ROOM_UNAVAILABLE`, `ROOM_OCCUPIED`, `ROOM_NOT_READY`, and `SLOT_CONFLICT`. Null when nothing blocks the check-in or the booking is not held.',
    ),
  rental: z
    .object({ id: z.int(), status: z.enum(ROOM_RENTAL_STATUSES) })
    .nullable()
    .describe(
      "The booking's latest study-room rental and its derived status, or null when the guest never checked in.",
    ),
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
  search: 'Case- and accent-insensitive search by booking code, room code or name, representative name, or at least three phone digits.',
  sort: 'Sort by booked start or numeric booking code; ID breaks ties in the same direction. Defaults to start-asc.',
  page: 'One-based page number.',
  pageSize: 'Number of bookings per page.',
  roomId: 'Only bookings that occupy this study room.',
  status: 'Only bookings in this lifecycle state (HELD, CHECKED_IN, CANCELLED, or NO_SHOW).',
  fromDate:
    'First Asia/Ho_Chi_Minh opening day to list. A booking matches when its stay overlaps the range, so a stay that ends on this day is included. Supply the boundary alone for an open-ended range.',
  toDate:
    'Last Asia/Ho_Chi_Minh opening day to list. Must not be earlier than `fromDate`; supply it alone for an open-ended range.',
};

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
  500: 'A stored booking policy value is invalid (BOOKING_POLICY_INVALID).',
};

const bookingDetailErrorDescriptions: Record<number, string> = {
  400: 'Invalid booking identifier (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: 'The staff account holds neither rooms.manage nor sales.manage (FORBIDDEN).',
  404: 'Booking not found (BOOKING_NOT_FOUND).',
  500: 'A stored booking policy value is invalid (BOOKING_POLICY_INVALID).',
};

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

/** The public bearer scheme a verified customer uses for lookup and self-cancellation. */
export const roomBookingSecuritySchemes = {
  roomBookingBearer: { type: 'http', scheme: 'bearer' },
} as const;

const roomBookingAccessOutput: z.ZodType<RoomBookingAccess> = z.object({
  accessToken: z
    .string()
    .describe('Short-lived bearer token bound to the verified email.'),
  expiresAt: z
    .iso.datetime()
    .describe('Instant the management token stops being accepted.'),
});

const customerBookingOutput = z.object({
  bookingCode: z
    .string()
    .regex(BOOKING_CODE_PATTERN)
    .describe('Counter-readable reference derived from the booking ID, for example `DP007`.'),
  roomId: z.int(),
  roomCode: z.string(),
  roomName: z.string(),
  guestCount: z.int().min(1).max(MAX_BOOKING_GUEST_COUNT),
  status: z.enum(ROOM_BOOKING_STATUSES),
  expectedCheckinAt: z.iso.datetime(),
  expectedCheckoutAt: z.iso.datetime(),
  cancellationDeadlineAt: z
    .iso.datetime()
    .describe('Instant after which this booking can no longer be cancelled online.'),
  checkInBlocker: z
    .null()
    .describe('Always null for guests; the check-in blocker is staff-only data.'),
  rental: z
    .null()
    .describe('Always null for guests; the stay summary is staff-only data.'),
  createdAt: z.iso.datetime(),
});

/**
 * The receipt of one online booking. It is the customer lookup shape plus the identifier, the
 * channel, and the advisory estimate, so a public response can never grow the representative
 * contact or the staff `allowedActions` that the staff calendar carries.
 */
const onlineBookingOutput: z.ZodType<OnlineRoomBookingView> =
  customerBookingOutput.extend({
    id: z.int(),
    channel: z.enum(ROOM_BOOKING_CHANNELS),
    estimate: roomEstimateOutput,
    estimateNote: z
      .string()
      .describe('States that the estimate is advisory and the final price is locked at check-in.'),
  });

const roomBookingReceipt: z.ZodType<RoomBookingReceipt> = z.object({
  booking: onlineBookingOutput,
  deliveryStatus: z
    .enum(ROOM_BOOKING_DELIVERY_STATUSES)
    .describe('Result of the confirmation email sent after the booking committed.'),
});

const customerLookupOutput: z.ZodType<RoomBookingCustomerLookup> = z.object({
  email: z.email().describe('The verified address these bookings belong to.'),
  bookings: z.array(customerBookingOutput),
});

const bookingCreateErrorDescriptions: Record<number, string> = {
  400: 'Invalid request body or interval, including an interval outside the supported MySQL TIMESTAMP(3) range (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: 'Origin rejected, or the staff account holds neither rooms.manage nor sales.manage (FORBIDDEN).',
  404: 'Study room not found or already soft-deleted (ROOM_NOT_FOUND).',
  409: 'Guest count above room capacity (ROOM_CAPACITY_EXCEEDED), effective booking or active rental in the interval (BOOKING_SLOT_TAKEN), the same guest already holds an overlapping booking in any room (CUSTOMER_BOOKING_CONFLICT), or booking writes remain busy after retries (BOOKING_CONFLICT).',
  422: 'Study room is not ACTIVE, for example in maintenance (ROOM_UNAVAILABLE).',
  500: 'A stored booking policy value (BOOKING_POLICY_INVALID) or room rounding policy value (ROOM_POLICY_INVALID) is invalid.',
};

const bookingActionErrorDescriptions: Record<number, string> = {
  400: 'Invalid booking identifier or request body (INVALID_INPUT).',
  401: 'Authentication session required or expired (SESSION_REQUIRED).',
  403: 'Origin rejected, or the staff account holds neither rooms.manage nor sales.manage (FORBIDDEN).',
  404: 'Booking not found (BOOKING_NOT_FOUND).',
  409: 'The booking cannot take this action now (BOOKING_NOT_CANCELLABLE): it is checked in or otherwise settled, or it is still inside its configured hold grace. A concurrent write for the same booking that stays deadlocked after the bounded retries answers BOOKING_CONFLICT.',
  500: 'A stored booking policy value is invalid (BOOKING_POLICY_INVALID).',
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
            'SMTP accepted the verification email. Returns the challenge reference, expiry, and booking policy.',
          content: jsonContent(roomBookingChallengeOutput),
        },
        ...errorResponses([400, 403, 413, 429, 500, 503], {
          400: 'Invalid email (INVALID_INPUT).',
          403: 'Foreign origin (ORIGIN_REJECTED).',
          413: `REQUEST_TOO_LARGE. Maximum JSON body size is ${ROOM_BOOKING_BODY_LIMIT_BYTES} bytes.`,
          429: 'Too many challenge requests from this caller within the current minute, or a code was issued for this address less than a minute ago (RATE_LIMITED).',
          500: 'A stored booking policy value is invalid (BOOKING_POLICY_INVALID).',
          503: 'Room booking email verification is not configured (ROOM_BOOKING_VERIFICATION_UNAVAILABLE) or the server could not send the verification email (EMAIL_SEND_FAILED). The resend cooldown still applies after a send failure.',
        }),
      },
    },
  },
  '/api/v1/public/room-bookings': {
    post: {
      tags: ['Bookings'],
      summary: 'Create an online study-room booking with a verified email',
      description:
        'Creates one study-room booking after the customer verifies the representative email. The booking date must fall inside the advertised booking window from today through the last bookable day in Asia/Ho_Chi_Minh, and its start must not be in the past. Invalid slots are refused with 400 INVALID_INPUT. The submitted code is consumed in the same transaction that serializes booking creation and locks the room, re-checks room serviceability, capacity, the effective busy intervals, and the same-guest rule, then inserts the booking as HELD with a BOOKING_CREATED audit entry. A refused creation rolls the consumption back, so the code stays usable. The representative name, phone, and email are required, and the interval follows the same half-hour opening-day rules as the assisted flow. The receipt is the customer-facing shape: the derived booking code, the room and stay, the instant self-cancellation closes, the advisory estimate, and `deliveryStatus`, the result of the confirmation email sent after commit (`SENT` or `FAILED`); a failed send never cancels the booking. The receipt never repeats the representative contact and carries no staff actions. Anonymous; a foreign origin is rejected with 403 ORIGIN_REJECTED and requests are rate-limited per caller address.',
      security: [],
      requestBody: {
        required: true,
        content: jsonContent(onlineRoomBooking, 'input'),
      },
      responses: {
        '201': {
          description:
            'Created HELD online booking with its derived `bookingCode`, advisory `estimate`, cancellation deadline, and confirmation `deliveryStatus`. The receipt carries no representative name, phone, or email and no staff actions.',
          content: jsonContent(roomBookingReceipt),
        },
        ...errorResponses([400, 403, 404, 409, 413, 422, 429, 500, 503], {
          400: 'Invalid request body or interval, including an interval outside the supported MySQL TIMESTAMP(3) range (INVALID_INPUT), a start in the past or a date past the last bookable day (INVALID_INPUT), a wrong, used, or attempt-exhausted code (VERIFICATION_INVALID), or an expired code (VERIFICATION_EXPIRED). No booking is created.',
          403: 'Foreign origin (ORIGIN_REJECTED).',
          404: 'Study room not found or already soft-deleted (ROOM_NOT_FOUND).',
          409: 'Guest count above room capacity (ROOM_CAPACITY_EXCEEDED), an effective booking or active rental in the interval (BOOKING_SLOT_TAKEN), the same customer already holds an overlapping booking in any room (CUSTOMER_BOOKING_CONFLICT), or booking writes remain busy after retries (BOOKING_CONFLICT).',
          413: `REQUEST_TOO_LARGE. Maximum JSON body size is ${ROOM_BOOKING_BODY_LIMIT_BYTES} bytes.`,
          422: 'Study room is not ACTIVE, for example in maintenance (ROOM_UNAVAILABLE).',
          429: 'Too many booking requests from this caller within the current minute (RATE_LIMITED).',
          500: 'A stored booking policy value (BOOKING_POLICY_INVALID) or room rounding policy value (ROOM_POLICY_INVALID) is invalid.',
          503: 'Room booking email verification is not configured (ROOM_BOOKING_VERIFICATION_UNAVAILABLE).',
        }),
      },
    },
  },
  '/api/v1/public/room-bookings/management': {
    post: {
      tags: ['Bookings'],
      summary: 'Exchange a verified room booking email code for a management token',
      description:
        `Consumes a study-room booking verification code and returns a short-lived bearer token bound to the verified email. The submitted challenge and code are the same pair the online creation flow consumes, so a code is single-use across both flows. The token is valid for ${ROOM_BOOKING_MANAGEMENT_DURATION_MINUTES} minutes and authorizes \`lookup\` and \`cancel\` for exactly that address. Anonymous; a foreign origin is rejected with 403 ORIGIN_REJECTED and requests are rate-limited per caller address.`,
      security: [],
      requestBody: {
        required: true,
        content: jsonContent(roomBookingManagementConfirmation, 'input'),
      },
      responses: {
        '200': {
          description:
            'Management token bound to the verified email and its expiry.',
          content: jsonContent(roomBookingAccessOutput),
        },
        ...errorResponses([400, 403, 409, 413, 429, 503], {
          400: 'Invalid request body (INVALID_INPUT), a wrong, used, or attempt-exhausted code (VERIFICATION_INVALID), or an expired code (VERIFICATION_EXPIRED). No token is issued.',
          403: 'Foreign origin (ORIGIN_REJECTED).',
          409: 'A concurrent write for the same challenge stayed deadlocked after the bounded retries (BOOKING_CONFLICT). No token is issued.',
          413: `REQUEST_TOO_LARGE. Maximum JSON body size is ${ROOM_BOOKING_BODY_LIMIT_BYTES} bytes.`,
          429: 'Too many management requests from this caller within the current minute (RATE_LIMITED).',
          503: 'Room booking email verification is not configured (ROOM_BOOKING_VERIFICATION_UNAVAILABLE).',
        }),
      },
    },
  },
  '/api/v1/public/room-bookings/lookup': {
    post: {
      tags: ['Bookings'],
      summary: 'List room bookings for the verified email',
      description:
        'Lists every study-room booking whose stored email is the address proven by the bearer token, ordered by booked start with the booking ID as the unique tie-breaker. Each item carries the derived booking code, the room, the stay, and `cancellationDeadlineAt`, the instant self-cancellation closes. Representative contacts are never part of this shape, and a booking that belongs to another address is invisible: the response is indistinguishable from one with no bookings. Requires the management token issued by `/verification` plus `/management`; a missing or expired token answers 401 BOOKING_ACCESS_REQUIRED. Anonymous apart from the token; a foreign origin is rejected with 403 ORIGIN_REJECTED and requests are rate-limited per caller address.',
      security: [{ roomBookingBearer: [] }],
      responses: {
        '200': {
          description:
            "The verified address and its bookings, each with its derived `bookingCode` and cancellation deadline.",
          content: jsonContent(customerLookupOutput),
        },
        ...errorResponses([401, 403, 429, 500, 503], {
          401: 'A management token is required, malformed, mis-signed, or expired (BOOKING_ACCESS_REQUIRED).',
          403: 'Foreign origin (ORIGIN_REJECTED).',
          429: 'Too many lookup requests from this caller within the current minute (RATE_LIMITED).',
          500: 'A stored booking policy value is invalid (BOOKING_POLICY_INVALID).',
          503: 'Room booking email verification is not configured (ROOM_BOOKING_VERIFICATION_UNAVAILABLE).',
        }),
      },
    },
  },
  '/api/v1/public/room-bookings/cancel': {
    post: {
      tags: ['Bookings'],
      summary: 'Cancel an own study-room booking before its deadline',
      description:
        'Cancels one `HELD` booking that carries the verified email, addressed by its derived `bookingCode` or its `bookingId` (exactly one). The cancellation is allowed strictly before the configured cancellation deadline, derived from the booking start and the stored booking policy; the interval is released for a new booking immediately. The booking row is locked, so a repeated cancellation returns the already-cancelled result with no second `BOOKING_CANCELLED` audit row and no refund effect, because nothing was prepaid. A `CHECKED_IN` booking is refused with `409 BOOKING_NOT_CANCELLABLE` and points the caller to the check-out flow; a `HELD` booking at or after its cancellation deadline is refused with the same code but a distinct message citing the missed deadline, never check-out. A booking owned by another address answers exactly like a missing one: `404 BOOKING_NOT_FOUND`. Requires the management token issued by `/verification` plus `/management`; a missing or expired token answers 401 BOOKING_ACCESS_REQUIRED. Anonymous apart from the token; a foreign origin is rejected with 403 ORIGIN_REJECTED and requests are rate-limited per caller address.',
      security: [{ roomBookingBearer: [] }],
      requestBody: {
        required: true,
        content: jsonContent(roomBookingCancellation, 'input'),
      },
      responses: {
        '200': {
          description:
            'The cancelled booking with its derived `bookingCode`; a repeated cancellation returns the same result.',
          content: jsonContent(customerBookingOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 413, 429, 500, 503], {
          400: 'Invalid body, or neither a canonical `bookingCode` nor a `bookingId` was supplied (INVALID_INPUT).',
          401: 'A management token is required, malformed, mis-signed, or expired (BOOKING_ACCESS_REQUIRED).',
          403: 'Foreign origin (ORIGIN_REJECTED).',
          404: 'No booking with that code or ID belongs to the verified email (BOOKING_NOT_FOUND).',
          409: 'The booking is checked in and must end through the check-out flow, is no longer held, or is at or past its cancellation deadline (BOOKING_NOT_CANCELLABLE); the messages differ so the caller can tell them apart. A concurrent write for the same booking that stays deadlocked after the bounded retries answers BOOKING_CONFLICT instead.',
          413: `REQUEST_TOO_LARGE. Maximum JSON body size is ${ROOM_BOOKING_BODY_LIMIT_BYTES} bytes.`,
          429: 'Too many cancellation requests from this caller within the current minute (RATE_LIMITED).',
          500: 'A stored booking policy value is invalid (BOOKING_POLICY_INVALID).',
          503: 'Room booking email verification is not configured (ROOM_BOOKING_VERIFICATION_UNAVAILABLE).',
        }),
      },
    },
  },
  '/api/v1/bookings': {
    get: {
      tags: ['Bookings'],
      summary: 'List study-room bookings for staff',
      description:
        'Returns the internal study-room calendar one page at a time, ordered by the requested start or booking code sort. Defaults to booked start ascending with booking ID as the tie-breaker. Filters compose before paging: `roomId` narrows to one room, `status` to one lifecycle state, and `fromDate`/`toDate` keep the bookings whose stay overlaps those Asia/Ho_Chi_Minh opening days. Each date boundary is optional and an open-ended range is valid. The count and the page rows are read in one RepeatableRead transaction, so `totalItems` and the page always come from the same snapshot, and a page past the end returns empty `items` with the actual filtered totals. Each item also carries `allowedActions`, the staff actions the server would accept right now under the configured hold grace. The response carries each booking\'s representative name, phone, and email because it is served only to callers holding rooms.manage or sales.manage; no public endpoint reuses this shape. Requires rooms.manage or sales.manage.',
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
        ...errorResponses([400, 401, 403, 500], bookingListErrorDescriptions),
      },
    },
    post: {
      tags: ['Bookings'],
      summary: 'Create a staff-assisted study-room booking',
      description:
        'Creates a study-room booking on a guest\'s behalf. The representative name and phone are required; the email is optional because counter and phone guests often have none. The interval is a date plus `HH:MM` boundaries on the fixed Asia/Ho_Chi_Minh offset, aligned to the half-hour grid and inside the 07:00-23:00 opening day; an interval that already started may be recorded, for example for a guest waiting at the counter. The booking starts as HELD and blocks its room until the booked start plus the configured hold grace. Creation locks the shared creation row and the target room, re-checks room serviceability, capacity, the effective busy intervals, and the same-guest rule inside one transaction, then writes the booking with a BOOKING_CREATED audit entry naming the acting employee. The response carries the deterministic booking code (DP plus the zero-padded booking ID) and an advisory estimate that applies the room minimum duration as a billing floor; the final price is locked at check-in, never here. Requires rooms.manage or sales.manage.',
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
        'Returns one booking from the internal study-room calendar with its representative name, phone, and email, its lifecycle state, its stay, the room it occupies, and `allowedActions` derived from the stored state and the configured hold grace. Authorization runs before the read, so an unauthorized caller cannot probe booking IDs. Requires rooms.manage or sales.manage; no public endpoint reuses this shape.',
      security: [{ staffCookie: [] }],
      parameters: [bookingIdParameter],
      responses: {
        '200': {
          description: 'Booking detail with the representative contact and occupying room.',
          content: jsonContent(bookingCalendarOutput),
        },
        ...errorResponses([400, 401, 403, 404, 500], bookingDetailErrorDescriptions),
      },
    },
  },
  '/api/v1/bookings/{bookingId}/cancel': {
    post: {
      tags: ['Bookings'],
      summary: 'Cancel a study-room booking as staff',
      description:
        'Cancels a HELD booking for the guest and frees its interval. The reason is mandatory because the decision must be explainable: it is trimmed and stored in the BOOKING_CANCELLED audit entry, which is written in the same transaction as the status change and names the acting employee. A booking that is already cancelled answers with the stored CANCELLED result and writes no second audit row, so the action is idempotent and creates no refund effect. A CHECKED_IN booking is refused with BOOKING_NOT_CANCELLABLE because the rental flow owns the stay from check-in onward. Requires rooms.manage or sales.manage.',
      security: [{ staffCookie: [] }],
      parameters: [bookingIdParameter],
      requestBody: {
        required: true,
        content: jsonContent(staffBookingCancellation, 'input'),
      },
      responses: {
        '200': {
          description:
            'The booking after the cancellation, with `allowedActions` reflecting its settled state.',
          content: jsonContent(bookingCalendarOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], bookingActionErrorDescriptions),
      },
    },
  },
  '/api/v1/bookings/{bookingId}/no-show': {
    post: {
      tags: ['Bookings'],
      summary: 'Mark a study-room booking as a no-show',
      description:
        'Marks a HELD booking NO_SHOW once its booked start plus the configured hold grace has elapsed, and writes BOOKING_HOLD_RELEASED in the same transaction. The guard reads the hold grace from the booking policy settings and is re-evaluated under the booking row lock, so the same booking, a repeated request, and the hold-expiry sweep all agree on when the release is due. A booking that is still inside its hold grace is refused with BOOKING_NOT_CANCELLABLE and stays HELD. A CHECKED_IN booking, and therefore any active rental, is never touched: it is refused with BOOKING_NOT_CANCELLABLE and left unchanged. Requires rooms.manage or sales.manage.',
      security: [{ staffCookie: [] }],
      parameters: [bookingIdParameter],
      responses: {
        '200': {
          description:
            'The released booking with status NO_SHOW, one BOOKING_HOLD_RELEASED audit entry, and no remaining `allowedActions`.',
          content: jsonContent(bookingCalendarOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], bookingActionErrorDescriptions),
      },
    },
  },
  '/api/v1/bookings/{bookingId}/check-in': {
    post: {
      tags: ['Bookings'],
      summary: 'Check a held study-room booking in',
      description:
        'Checks one HELD booking in with the actual guest count and starts the study-room stay. The booking and its room are locked in one transaction, matching the room-then-booking lock order of booking creation. The booking must be HELD inside its check-in window, from 15 minutes before the booked start until the booked start plus the configured hold grace; a cancelled, no-show, or already checked-in booking, or one outside that window, is refused with CHECK_IN_NOT_ALLOWED. The room must be ACTIVE, seat the guest count, have no active rental and no checked-out stay awaiting readiness, and have a free schedule over `[now, booked checkout)` excluding the booking itself; the server records its own check-in instant and snapshots the room rate, minimum duration, and effective rounding step. The booking becomes CHECKED_IN in the same transaction and ROOM_CHECKED_IN is audited. No order is created. Requires an open cashier shift and sales.manage; a foreign origin is rejected with 403 ORIGIN_REJECTED.',
      security: [{ staffCookie: [] }],
      parameters: [bookingIdParameter],
      requestBody: {
        required: true,
        content: jsonContent(bookingCheckIn, 'input'),
      },
      responses: {
        '201': {
          description:
            'The created IN_USE rental with its snapshot, linked booking, and server-computed check-in instant.',
          content: jsonContent(roomRentalOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 422, 500], {
          400: 'Invalid booking identifier or body (INVALID_INPUT).',
          401: 'Authentication session required or expired (SESSION_REQUIRED).',
          403: 'Foreign origin (ORIGIN_REJECTED), or the staff account lacks sales.manage (FORBIDDEN).',
          404: 'Booking not found (BOOKING_NOT_FOUND).',
          409: 'The booking cannot be checked in now (CHECK_IN_NOT_ALLOWED), no cashier shift is open (SHIFT_NOT_OPEN), an active rental still occupies the room (ROOM_OCCUPIED), a checked-out stay is not yet confirmed ready (ROOM_NOT_READY), the guest count exceeds room capacity (ROOM_CAPACITY_EXCEEDED), or the room is booked in the interval (SLOT_CONFLICT).',
          422: 'Study room is not ACTIVE, for example in maintenance (ROOM_UNAVAILABLE).',
          500: 'A stored booking policy value (BOOKING_POLICY_INVALID) or room rounding policy value (ROOM_POLICY_INVALID) is invalid.',
        }),
      },
    },
  },
};
