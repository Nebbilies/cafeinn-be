import { z } from "zod";
import {
  paginationParameters,
  paginatedResponse,
} from "../common/pagination.ts";
import { resourceIdValue } from "../common/schemas/resource-id.schema.ts";
import {
  admissionReceipt,
  admissionSearch,
  batchMetadata,
  bookedAdmission,
  directAdmission,
  directAdmissionBatch,
  recordedOperation,
} from "../modules/event-admissions/event-admissions.schema.ts";

function schema(value: z.ZodType, io: "input" | "output" = "output") {
  return z.toJSONSchema(value, { target: "openapi-3.0", io });
}
function json(value: z.ZodType, io: "input" | "output" = "output") {
  return { "application/json": { schema: schema(value, io) } };
}
const nonnegative = z.int().nonnegative();
const instant = z.iso.datetime();
const id = resourceIdValue;
const context = z.object({
  programId: id,
  opensAt: instant,
  closesAt: instant,
  canAdmit: z.boolean(),
  reason: z
    .enum(["EVENT_ADMISSION_CLOSED", "EVENT_ADMISSION_UPDATING"])
    .nullable(),
  capacity: nonnegative,
  surchargePerPerson: nonnegative,
  arrived: nonnegative,
  held: nonnegative,
  remaining: nonnegative,
});
const summary = z.object({
  attendanceId: id,
  bookingCode: z.string().nullable(),
  contactName: z.string().nullable(),
  phone: z.string().nullable(),
  arrivedGuestCount: nonnegative,
  createdAt: instant,
});
const detail = summary.extend({
  checkIns: z.array(
    z.object({
      id,
      guestCount: nonnegative,
      createdAt: instant,
      metadata: batchMetadata.extend({ employeeId: id.nullable() }).nullable(),
      operation: recordedOperation.nullable(),
      surcharge: z
        .object({
          id,
          unitPrice: nonnegative,
          amount: nonnegative,
          orderId: id.nullable(),
          collectedAmount: nonnegative,
          remainingAmount: nonnegative,
        })
        .nullable(),
    }),
  ),
});
const error = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    maxGuestCount: nonnegative.optional(),
  }),
});
function failure(description: string) {
  return { description, content: json(error) };
}
function ok(description: string, output: z.ZodType) {
  return { description, content: json(output) };
}
function parameter(name: string, location: "path" | "query", value: z.ZodType) {
  return {
    name,
    in: location,
    required: location === "path",
    schema: schema(value),
  };
}
const path = "/api/v1/programs/{programId}/admissions";
const parameters = [parameter("programId", "path", id)];
const listParameters = [
  ...parameters,
  parameter("page", "query", paginationParameters.page),
  parameter("pageSize", "query", paginationParameters.pageSize),
  parameter("search", "query", admissionSearch),
];
const staff = { tags: ["Event admissions"], security: [{ staffCookie: [] }] };
const errors = {
  400: failure("INVALID_INPUT"),
  401: failure("SESSION_REQUIRED"),
  403: failure("FORBIDDEN or ORIGIN_REJECTED"),
  404: failure("PROGRAM_NOT_FOUND or EVENT_ADMISSION_EVENT_NOT_FOUND"),
  500: failure("INTERNAL_ERROR"),
};
const receipt = admissionReceipt.extend({ replayed: z.boolean() });

function writeOperation(
  operationId: string,
  summary: string,
  description: string,
  body: z.ZodType,
  pathParameters = parameters,
) {
  return {
    ...staff,
    parameters: pathParameters,
    operationId,
    summary,
    description: [
      "Requires events.manage. The special event must be published and accepting guests.",
      description,
      "Send the sessionId from the login that reviewed the arrival as expectedSessionId, including on retries.",
      "Set guestConfirmed after disclosing the surcharge. Send the displayed unit price as expectedSurchargePerPerson.",
      "Send the sessionId of the reviewed staff session as expectedSessionId. The authenticated cookie session must match.",
      "Generate one operationId for each submission and reuse it unchanged after timeouts. A matching retry from the original operator returns the original receipt, including its seat counts.",
      "diningTableId records an optional table in the event area. Each check-in records one surcharge, including a zero charge for free events. The POS links the order and collects payment separately.",
    ].join(" "),
    requestBody: { required: true, content: json(body, "input") },
    responses: {
      ...errors,
      200: ok("Previously recorded check-in. replayed is true.", receipt),
      201: ok("Check-in recorded. replayed is false.", receipt),
      404: failure(
        "PROGRAM_NOT_FOUND, EVENT_ADMISSION_EVENT_NOT_FOUND, EVENT_BOOKING_NOT_FOUND, EVENT_ATTENDANCE_NOT_FOUND, AREA_NOT_FOUND or TABLE_NOT_FOUND",
      ),
      409: failure(
        "STAFF_SESSION_CHANGED, EVENT_ADMISSION_CLOSED, EVENT_ADMISSION_UPDATING, BOOKING_ALREADY_ARRIVED, BOOKING_HOLD_UNAVAILABLE, BOOKING_ARRIVALS_CHANGED, BOOKING_HOLD_EXCEEDED, EVENT_ATTENDANCE_BOOKING_LINKED, EVENT_ATTENDANCE_ARRIVALS_CHANGED, EVENT_CAPACITY_EXCEEDED, DIRECT_ADMISSION_ACTIVE_BOOKING, DIRECT_ADMISSION_CONFIRM_NEW_GUESTS, EVENT_SURCHARGE_CHANGED, ADMISSION_OPERATION_CONFLICT or EVENT_ADMISSION_CONFLICT. Capacity errors include error.maxGuestCount.",
      ),
      413: failure("REQUEST_TOO_LARGE"),
      422: failure(
        "BOOKING_CONTACT_MISMATCH, SURCHARGE_NOT_ACCEPTED, EVENT_SURCHARGE_OUT_OF_RANGE, EVENT_ADMISSION_TABLE_OUTSIDE_AREA, TABLE_UNAVAILABLE or AREA_UNAVAILABLE",
      ),
      429: failure("RATE_LIMITED"),
    },
  };
}

export const eventAdmissionPaths = {
  [path + "/tables"]: {
    get: {
      ...staff,
      parameters: listParameters,
      operationId: "listEventAdmissionTables",
      summary: "List active table choices in the event area",
      description: "Requires events.manage. Search by table code. Results are ordered by code then ID.",
      responses: {
        ...errors,
        200: ok("Table choices.", paginatedResponse(z.object({ id, code: z.string() }))),
        404: failure("PROGRAM_NOT_FOUND, EVENT_ADMISSION_EVENT_NOT_FOUND or AREA_NOT_FOUND"),
        422: failure("AREA_UNAVAILABLE"),
      },
    },
  },
  [path + "/context"]: {
    get: {
      ...staff,
      parameters,
      operationId: "getEventAdmissionContext",
      summary: "Get admission eligibility and capacity",
      description:
        "Requires events.manage. Admission opens 15 minutes before start and closes at the event end. Remaining places exclude arrivals and outstanding holds. The write endpoints check the current offer again.",
      responses: {
        ...errors,
        200: ok("Current admission context.", context),
        404: failure(
          "PROGRAM_NOT_FOUND, EVENT_ADMISSION_EVENT_NOT_FOUND or AREA_NOT_FOUND",
        ),
        422: failure("AREA_UNAVAILABLE"),
      },
    },
  },
  [path + "/bookings"]: {
    post: writeOperation(
      "admitEventBooking",
      "Check in a reservation batch",
      "Find the group with POST /bookings/lookup. Verify the booking code and the registered phone or email in bookingContact. Supply representativeName when someone claims the booking on behalf of its contact. Send the last observed arrivedGuestCount as expectedArrivedGuestCount. The batch must fit the active hold. Additional guests use direct admission.",
      bookedAdmission,
    ),
  },
  [path + "/walk-ins"]: {
    post: writeOperation(
      "admitEventWalkIn",
      "Admit direct or already seated guests",
      "Admission uses general capacity. A matching phone with an active hold blocks the request. For other matches, set newGuestsConfirmed after verifying these are new arrivals.",
      directAdmission,
    ),
  },
  [path + "/{attendanceId}/batches"]: {
    post: writeOperation(
      "appendDirectEventAdmissionBatch",
      "Add a batch to an existing direct attendance",
      "Select an existing walk-in or already-seated attendance in the event. Send the last observed arrivedGuestCount as expectedArrivedGuestCount. Submit only additional arrivals within the event's general capacity.",
      directAdmissionBatch,
      [...parameters, parameter("attendanceId", "path", id)],
    ),
  },
  [path]: {
    get: {
      ...staff,
      operationId: "listEventAdmissions",
      summary: "List event attendances",
      description:
        "Requires events.manage. Search by exact operation ID for a recorded receipt, attendance ID (for example #123), exact booking code, name, or phone. Results are ordered by newest attendance and descending ID.",
      parameters: listParameters,
      responses: {
        ...errors,
        200: ok("Attendance page.", paginatedResponse(summary)),
      },
    },
  },
  [path + "/{attendanceId}"]: {
    get: {
      ...staff,
      operationId: "getEventAttendance",
      summary: "Get attendance with check-in batches and surcharge sources",
      description:
        "Requires events.manage. Batches are ordered oldest first. Each audited operation includes its original receipt and operation ID. Historical records can have missing operation, metadata or surcharge. Collected amounts include successful collection allocations for the surcharge. Refunds do not reopen the amount due.",
      parameters: [...parameters, parameter("attendanceId", "path", id)],
      responses: {
        ...errors,
        200: ok("Attendance detail.", detail),
        404: failure(
          "PROGRAM_NOT_FOUND, EVENT_ADMISSION_EVENT_NOT_FOUND or EVENT_ATTENDANCE_NOT_FOUND",
        ),
      },
    },
  },
};
