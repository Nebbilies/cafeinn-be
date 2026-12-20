import { z } from "zod";
import { paginatedResponse } from "../common/pagination.ts";
import { resourceIdValue } from "../common/schemas/resource-id.schema.ts";
import {
  BookingChannel,
  EventBookingStatus,
} from "../generated/prisma/enums.ts";
import {
  BOOKING_BODY_LIMIT_BYTES,
  CANCELLATION_BLOCKS,
  DELIVERY_STATES,
} from "../modules/event-reservations/constants/event-reservations.constants.ts";
import {
  bookingReference,
  guestLookup,
  managementConfirmation,
  onlineCreation,
  staffBookingReference,
  staffCancellation,
  staffCreation,
  staffLookup,
  verificationRequest,
} from "../modules/event-reservations/event-reservations.schema.ts";
import { bookingCodeInput } from "../modules/event-reservations/utils/booking-validation.ts";

const instant = z.iso.datetime();
const count = z.int().nonnegative();
const program = z.strictObject({
  id: resourceIdValue,
  name: z.string(),
  startsAt: instant,
  endsAt: instant,
});
const terms = program.omit({ id: true }).extend({
  programId: resourceIdValue,
  areaId: resourceIdValue,
  capacityLimit: count,
  surchargePerPerson: count,
  registrationDeadline: instant,
  cancellationDeadline: instant,
  holdUntil: instant,
  termsToken: z.string().regex(/^[a-f0-9]{64}$/),
});
const booking = z.strictObject({
  bookingCode: bookingCodeInput,
  program,
  channel: z.enum(BookingChannel),
  status: z.enum(EventBookingStatus),
  guestCount: count,
  arrivedGuestCount: count,
  heldGuestCount: count,
  surchargePerPerson: count,
  holdUntil: instant,
  cancellationDeadline: instant,
  createdAt: instant,
  cancelledByEvent: z.boolean().describe("True when the event cancellation caused this booking to be cancelled."),
  canCancel: z.boolean(),
  cancellationReason: z.enum(CANCELLATION_BLOCKS).nullable(),
});
const staffBooking = booking.extend({
  bookingId: resourceIdValue,
  contactName: z.string(),
  email: z.string().nullable(),
  phone: z.string().nullable(),
  notes: z.string().nullable(),
});
const delivery = z.strictObject({ deliveryStatus: z.enum(DELIVERY_STATES) });
const lookupDelivery = {
  deliveryStatus: z.enum(DELIVERY_STATES).nullable().describe(
    "Result of the latest recorded confirmation attempt. NO_EMAIL means no booking email; null means no result was recorded.",
  ),
};
const guestAccess = z.strictObject({ accessToken: z.string(), expiresAt: instant });
const errorEnvelope = z.strictObject({
  error: z.strictObject({ code: z.string(), message: z.string() }),
});
const changedTerms = errorEnvelope.extend({ currentTerms: terms });

export const eventBookingSecuritySchemes = {
  eventBookingBearer: { type: "http", scheme: "bearer" },
};

function json(
  value: z.ZodType,
  io: "input" | "output" = "output",
  example?: unknown,
) {
  return {
    "application/json": {
      schema: z.toJSONSchema(value, { target: "openapi-3.0", io }),
      ...(example !== undefined && { example }),
    },
  };
}

const errorDescriptions = {
  400: "INVALID_INPUT or INVALID_BOOKING_CODE for invalid, expired, or used email codes.",
  401: "SESSION_REQUIRED for staff or BOOKING_ACCESS_REQUIRED for guest management.",
  403: "FORBIDDEN or ORIGIN_REJECTED.",
  404: "EVENT_BOOKING_EVENT_NOT_FOUND, EVENT_BOOKING_NOT_FOUND, PROGRAM_NOT_FOUND, or AREA_NOT_FOUND.",
  409: "The operation conflicts with current booking, registration, or capacity state.",
  413: `REQUEST_TOO_LARGE. Maximum JSON body size is ${BOOKING_BODY_LIMIT_BYTES} bytes.`,
  422: "AREA_UNAVAILABLE.",
  429: "RATE_LIMITED. Request limits apply per IP. OTP issuance also has an email cooldown.",
  500: "INTERNAL_ERROR.",
  503: "EVENT_BOOKING_VERIFICATION_UNAVAILABLE.",
};

type Options = {
  input?: z.ZodType;
  example?: unknown;
  security?: "staffCookie" | "eventBookingBearer";
  scoped?: boolean;
  optionalBody?: boolean;
  status?: 200 | 201 | 202;
  errors?: (keyof typeof errorDescriptions)[];
  conflict?: string;
  returnsTerms?: boolean;
  description?: string;
};

function operation(
  operationId: string,
  summary: string,
  output: z.ZodType,
  options: Options = {},
) {
  const codes = [
    400,
    500,
    ...(options.errors ?? []),
  ] as (keyof typeof errorDescriptions)[];
  if (options.input) codes.push(403, 413);
  if (options.security) codes.push(401);
  if (options.conflict) codes.push(409);
  return {
    operationId,
    summary,
    tags: ["Event reservations"],
    ...(options.description && { description: options.description }),
    security: options.security ? [{ [options.security]: [] }] : [],
    ...(options.scoped && {
      parameters: [
        {
          name: "programId",
          in: "path",
          required: true,
          schema: z.toJSONSchema(resourceIdValue, { target: "openapi-3.0" }),
        },
      ],
    }),
    ...(options.input && {
      requestBody: {
        required: !options.optionalBody,
        content: json(options.input, "input", options.example),
      },
    }),
    responses: {
      [options.status ?? 200]: { description: summary, content: json(output) },
      ...Object.fromEntries(
        codes.map((code) => [
          code,
          {
            description:
              code === 409 ? options.conflict : errorDescriptions[code],
            content: json(
              code === 409 && options.returnsTerms
                ? z.union([changedTerms, errorEnvelope])
                : errorEnvelope,
            ),
          },
        ]),
      ),
    },
  };
}

const publicPrograms = "/api/v1/public/programs/{programId}";
const guestBookings = "/api/v1/public/event-bookings";
const staffBookings = "/api/v1/programs/{programId}/bookings";
const staff = { security: "staffCookie", scoped: true } as const;
const guest = { security: "eventBookingBearer" } as const;
const referenceExample = { bookingCode: "SK-000123" };
const expectedSessionId = "61a47b10-6e86-4ac0-9125-b39d82920683";
const staffSessionConflict = "STAFF_SESSION_CHANGED when expectedSessionId does not match the authenticated cookie session.";
const email = "guest@example.com";
const intentExample = {
  contactName: "Minh Nguyen",
  phone: "0901234567",
  guestCount: 3,
  termsToken: "a".repeat(64),
};
const challengeExample = { challenge: "1." + "b".repeat(64), code: "123456" };
const createConflict =
  "EVENT_REGISTRATION_CLOSED, EVENT_BOOKING_DUPLICATE, EVENT_CAPACITY_EXCEEDED, EVENT_BOOKING_CONFLICT, or EVENT_BOOKING_TERMS_CHANGED. Duplicate detection uses the normalized phone number across both booking channels. Changed terms include currentTerms.";
const cancelConflict =
  "BOOKING_ALREADY_CHECKED_IN, BOOKING_HOLD_UNAVAILABLE, BOOKING_CANCELLATION_CLOSED, or EVENT_BOOKING_CONFLICT.";
const resendConflict =
  "BOOKING_CONFIRMATION_UNAVAILABLE or EVENT_BOOKING_CONFLICT.";

export const eventReservationPaths = {
  [publicPrograms + "/booking-terms"]: {
    get: operation(
      "getEventBookingTerms",
      "Read current special-event booking terms",
      terms,
      {
        scoped: true,
        errors: [404, 422],
        conflict: "EVENT_REGISTRATION_CLOSED.",
      },
    ),
  },
  [publicPrograms + "/bookings"]: {
    post: operation(
      "createOnlineEventBooking",
      "Verify email and reserve event places",
      delivery.extend({ booking, ...guestAccess.shape }),
      {
        scoped: true,
        status: 201,
        input: onlineCreation,
        example: { ...intentExample, email, ...challengeExample },
        errors: [404, 422, 429, 503],
        conflict: createConflict,
        returnsTerms: true,
        description:
          "Use the current termsToken and the same normalized intent submitted when requesting the code. After commit, the response includes a 15-minute Bearer credential for the verified email. A committed booking remains valid if delivery fails.",
      },
    ),
  },
  [guestBookings + "/verification/request"]: {
    post: operation(
      "requestEventBookingCode",
      "Request a booking verification code",
      z.strictObject({
        challenge: z.string(),
        expiresAt: instant,
      }),
      {
        status: 202,
        input: verificationRequest,
        example: {
          action: "CREATE",
          programId: 12,
          booking: { ...intentExample, email },
        },
        errors: [429, 503],
        conflict: "EVENT_BOOKING_CONFLICT.",
        description:
          "CREATE verifies an exact booking intent. MANAGE verifies an address for lookup, cancellation, and resend. No seats are held at this step.",
      },
    ),
  },
  [guestBookings + "/verification/confirm"]: {
    post: operation(
      "confirmEventBookingAccess",
      "Verify an email for guest booking management",
      guestAccess,
      {
        input: managementConfirmation,
        example: { email, ...challengeExample },
        errors: [429, 503],
        conflict: "EVENT_BOOKING_CONFLICT.",
      },
    ),
  },
  [guestBookings + "/lookup"]: {
    post: operation(
      "lookupOwnEventBookings",
      "List reservations for the verified email",
      paginatedResponse(booking.extend(lookupDelivery)),
      {
        ...guest,
        input: guestLookup,
        optionalBody: true,
        example: { page: 1, pageSize: 10 },
        errors: [429, 503],
      },
    ),
  },
  [guestBookings + "/cancel"]: {
    post: operation(
      "cancelOwnEventBooking",
      "Cancel a verified reservation before its deadline",
      booking,
      {
        ...guest,
        input: bookingReference,
        example: referenceExample,
        errors: [404, 429, 503],
        conflict: cancelConflict,
      },
    ),
  },
  [guestBookings + "/resend"]: {
    post: operation(
      "resendOwnEventBookingConfirmation",
      "Resend a verified booking confirmation",
      delivery,
      {
        ...guest,
        input: bookingReference,
        example: referenceExample,
        errors: [404, 429, 503],
        conflict: resendConflict,
      },
    ),
  },
  [staffBookings]: {
    post: operation(
      "createStaffEventBooking",
      "Reserve event places on behalf of a customer",
      delivery.extend({ booking: staffBooking }),
      {
        ...staff,
        status: 201,
        input: staffCreation,
        example: { ...intentExample, guestConfirmed: true, expectedSessionId },
        errors: [404, 422],
        conflict: staffSessionConflict + " " + createConflict,
        returnsTerms: true,
        description: "Requires events.manage.",
      },
    ),
  },
  [staffBookings + "/lookup"]: {
    post: operation(
      "lookupStaffEventBookings",
      "Find bookings for a selected event",
      paginatedResponse(staffBooking.extend(lookupDelivery)),
      {
        ...staff,
        input: staffLookup,
        example: {
          search: { by: "CODE", value: referenceExample.bookingCode },
          expectedSessionId,
          page: 1,
          pageSize: 10,
        },
        errors: [404],
        conflict: staffSessionConflict,
        description:
          "Requires events.manage. Search an exact booking code, email, or phone.",
      },
    ),
  },
  [staffBookings + "/cancel"]: {
    post: operation(
      "cancelStaffEventBooking",
      "Cancel an active hold at a customer's request",
      booking,
      {
        ...staff,
        input: staffCancellation,
        example: {
          ...referenceExample,
          reason: "Customer requested cancellation.",
          expectedSessionId,
        },
        errors: [404],
        conflict: staffSessionConflict + " " + cancelConflict,
        description:
          "Requires events.manage. The group must have zero recorded arrivals.",
      },
    ),
  },
  [staffBookings + "/resend"]: {
    post: operation(
      "resendStaffEventBookingConfirmation",
      "Resend confirmation for a selected event booking",
      delivery,
      {
        ...staff,
        input: staffBookingReference,
        example: { ...referenceExample, expectedSessionId },
        errors: [404, 429],
        conflict: staffSessionConflict + " " + resendConflict,
        description: "Requires events.manage.",
      },
    ),
  },
};
