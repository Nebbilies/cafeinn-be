import { z } from "zod";
import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { paginatedResponse, paginationParameters } from "../common/pagination.ts";
import {
  SHIFTS_MANAGE_PERMISSION,
  SHIFTS_REPORT_PERMISSION,
} from "../modules/shifts/constants/shifts.constants.ts";
import {
  closeShiftSchema,
  currentShiftOutput,
  handoverPreviewOutput,
  listShiftsQuery,
  openShiftSchema,
  shiftCashMovementInput,
  shiftCashMovementOutput,
  shiftCloseOutput,
  shiftDetailOutput,
  shiftHistoryRow,
  shiftOutput,
} from "../modules/shifts/shifts.schema.ts";

const error = z.strictObject({
  error: z.strictObject({ code: z.string(), message: z.string() }),
});

const errorContent = {
  "application/json": {
    schema: z.toJSONSchema(error, { target: "openapi-3.0", io: "output" }),
  },
} as const;

function previewConflictContent(operation: "OPEN" | "CLOSE", preview: z.ZodType) {
  const stale = z.strictObject({
    error: z.strictObject({
      code: z.literal("SHIFT_PREVIEW_CHANGED"),
      message: z.string(),
      details: z.strictObject({ operation: z.literal(operation), preview }),
    }),
  });
  return jsonContent(z.union([error, stale]));
}

function jsonContent(schema: z.ZodType) {
  return {
    "application/json": {
      schema: z.toJSONSchema(schema, { target: "openapi-3.0", io: "output" }),
    },
  };
}

const unauthorized = {
  description: "SESSION_REQUIRED. Missing or expired staff session.",
  content: errorContent,
};
const forbidden = {
  description: `FORBIDDEN requires ${SHIFTS_MANAGE_PERMISSION}. ORIGIN_REJECTED rejects foreign-origin writes.`,
  content: errorContent,
};
const reportForbidden = {
  description: `FORBIDDEN requires ${SHIFTS_REPORT_PERMISSION}.`,
  content: errorContent,
};
const internalError = {
  description: "INTERNAL_ERROR. Details are withheld.",
  content: errorContent,
};

const shiftPathId = {
  in: "path",
  name: "id",
  required: true,
  schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
} as const;

const historyQueryDescriptions = {
  from: "Inclusive instant bounding the shift's openedAt, with UTC offset and up to millisecond precision.",
  to: "Exclusive instant bounding the shift's openedAt, with UTC offset, after from.",
  employeeId: "Filter by the responsible employee ID.",
  status: "Filter by custody state: OPEN has no close instant, CLOSED has one.",
  sortBy: "Order by the open instant, the close instant, or the shift ID.",
  sortOrder: "Direction applied to sortBy; the shift ID breaks ties.",
  page: "One-based page number.",
  pageSize: "Number of shifts per page, at most 50.",
};

const historyQueryParameters = Object.entries({
  ...listShiftsQuery.shape,
  ...paginationParameters,
}).map(([name, schema]) => ({
  in: "query",
  name,
  description: historyQueryDescriptions[name as keyof typeof historyQueryDescriptions],
  required: false,
  schema: z.toJSONSchema(schema, { target: "openapi-3.0", io: "input" }),
}));

export const shiftPaths = {
  "/api/v1/shifts": {
    get: {
      tags: ["Shifts"],
      summary: "List cashier shift history",
      description:
        `Returns a filtered, paginated page of cashier shifts ordered by the allowlisted sort with the shift ID as tie-breaker. ` +
        `from is inclusive and to is exclusive on openedAt, employeeId filters the responsible employee, and status OPEN or CLOSED ` +
        `maps to a null or recorded close instant. page defaults to 1 and pageSize to 10 with a maximum of 50; a page past the end ` +
        `returns no items with the filtered totals. The count and the page rows share one RepeatableRead snapshot and nothing is written. ` +
        `Requires ${SHIFTS_REPORT_PERMISSION}; it grants no drawer control.`,
      security: [{ staffCookie: [] }],
      parameters: historyQueryParameters,
      responses: {
        "200": {
          description: "One page of cashier shift history.",
          content: jsonContent(paginatedResponse(shiftHistoryRow)),
        },
        "400": {
          description:
            "INVALID_INPUT. page must be at least 1, pageSize 1..50, from and to must be supported instants with to after from, employeeId a positive integer, status OPEN or CLOSED, sortBy openedAt, closedAt, or id, and sortOrder asc or desc.",
          content: errorContent,
        },
        "401": unauthorized,
        "403": reportForbidden,
        "500": internalError,
      },
    },
  },
  "/api/v1/shifts/open": {
    post: {
      tags: ["Shifts"],
      summary: "Open a cashier shift",
      description:
        `Opens one shift and accepts the current handover in the same transaction. ` +
        `Use the revision from the opening preview. On a change, review the replacement preview before trying again. ` +
        `Opening cash equals the previous counted cash plus the non-negative adjustment. The first shift carries zero. ` +
        `Requires ${SHIFTS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: z.toJSONSchema(openShiftSchema, {
              target: "openapi-3.0",
              io: "input",
            }),
            example: { revision: "a".repeat(64), openingCashAdjustment: 25_000 },
          },
        },
      },
      responses: {
        "201": {
          description: "The cashier shift is open and owns the drawer.",
          content: jsonContent(shiftOutput),
        },
        "400": {
          description:
            "INVALID_INPUT. Send a valid revision and an optional whole opening cash adjustment in 0..2147483647.",
          content: errorContent,
        },
        "401": unauthorized,
        "403": forbidden,
        "409": {
          description:
            "SHIFT_PREVIEW_CHANGED provides the current opening preview. SHIFT_ALREADY_OPEN means the drawer is already open. SHIFT_WRITE_CONFLICT means the write lock timed out.",
          content: previewConflictContent("OPEN", handoverPreviewOutput),
        },
        "500": internalError,
      },
    },
  },
  "/api/v1/shifts/current/cash-movements": {
    post: {
      tags: ["Shifts"],
      summary: "Record a drawer cash movement",
      description:
        `Records non-sales CASH_IN or CASH_OUT against the supplied shiftId. Supply a UUID requestId for each movement and a reason. ` +
        `Retry with the same shiftId, requestId and values to receive the original response, including after the shift closes. ` +
        `A new movement requires the targeted shift to be open. ` +
        `Requires ${SHIFTS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: z.toJSONSchema(shiftCashMovementInput, {
              target: "openapi-3.0",
              io: "input",
            }),
            example: { shiftId: 7, requestId: "ab26c409-1e4f-4c35-846b-6ed46a05ab26", kind: "CASH_IN", amount: 15_000, reason: "Change for the drawer" },
          },
        },
      },
      responses: {
        "201": {
          description: "The newly recorded cash movement or the original movement on an exact retry.",
          content: jsonContent(shiftCashMovementOutput),
        },
        "400": {
          description:
            "INVALID_INPUT. Send a shift ID, UUID requestId, CASH_IN or CASH_OUT, whole amount in 1..4294967295 and a non-blank reason of at most 255 characters.",
          content: errorContent,
        },
        "401": unauthorized,
        "403": forbidden,
        "409": {
          description:
            "SHIFT_NOT_OPEN when no shift is open. SHIFT_TARGET_CHANGED when another shift is open. SHIFT_REQUEST_CONFLICT when a request ID belongs to different values or an actor. SHIFT_WRITE_CONFLICT when the write lock times out.",
          content: errorContent,
        },
        "500": internalError,
      },
    },
  },
  "/api/v1/shifts/current": {
    get: {
      tags: ["Shifts"],
      summary: "Read the current open shift",
      description:
        `Returns the open shift, expected drawer cash, movement breakdown, pending handover and closing revision. ` +
        `Cash collected and awaiting reconciliation is included in drawer cash and displayed separately. ` +
        `Pending bank-transfer collections and refunds are excluded from expected drawer cash and listed in pending handover. ` +
        `Reconciliation transactions recorded without a shift carry a null receivedInShiftId. ` +
        `Requires ${SHIFTS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      responses: {
        "200": {
          description: "The current open shift with live expected cash.",
          content: jsonContent(currentShiftOutput),
        },
        "401": unauthorized,
        "403": forbidden,
        "409": {
          description: "SHIFT_NOT_OPEN when no cashier shift is open.",
          content: errorContent,
        },
        "500": internalError,
      },
    },
  },
  "/api/v1/shifts/handover-preview": {
    get: {
      tags: ["Shifts"],
      summary: "Preview the next shift handover",
      description:
        `Returns the latest close reconciliation, the live and preserved handover lists, and the active shift’s accepted handover when available. ` +
        `Use the opening revision before opening a shift. It is null while a shift is open. ` +
        `The first shift has zero carryover and no previous reconciliation. ` +
        `Requires ${SHIFTS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      responses: {
        "200": {
          description: "The pre-open handover preview.",
          content: jsonContent(handoverPreviewOutput),
        },
        "401": unauthorized,
        "403": forbidden,
        "500": internalError,
      },
    },
  },
  "/api/v1/shifts/{id}/close": {
    post: {
      tags: ["Shifts"],
      summary: "Close a cashier shift and record its cash reconciliation",
      description:
        `Closes the shift after comparing the supplied closing revision with the current drawer cash and pending handover. ` +
        `A stale preview returns the replacement preview with 409 and leaves the shift open. A non-zero difference requires an explanation. ` +
        `The close audit preserves the cash breakdown and handover in one transaction. Counted cash carries into the next shift. ` +
        `Matching counted cash and normalized explanation replay a complete saved close. Missing evidence or different values return SHIFT_ALREADY_CLOSED. ` +
        `Requires ${SHIFTS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [shiftPathId],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            schema: z.toJSONSchema(closeShiftSchema, {
              target: "openapi-3.0",
              io: "input",
            }),
            example: { revision: "b".repeat(64), countedCash: 240_000, explanation: "Counted twice" },
          },
        },
      },
      responses: {
        "200": {
          description:
            "The closed shift with its expected cash, counted cash, signed difference, explanation, and captured handover.",
          content: jsonContent(shiftCloseOutput),
        },
        "400": {
          description:
            "INVALID_INPUT. Send a valid revision and whole countedCash in 0..4294967295. A non-zero difference requires an explanation of at most 255 characters.",
          content: errorContent,
        },
        "401": unauthorized,
        "403": forbidden,
        "404": {
          description: "SHIFT_NOT_FOUND. No cashier shift has the requested identifier.",
          content: errorContent,
        },
        "409": {
          description:
            "SHIFT_PREVIEW_CHANGED provides the current closing preview. SHIFT_ALREADY_CLOSED means different values or missing close evidence. SHIFT_WRITE_CONFLICT means the write lock timed out.",
          content: previewConflictContent("CLOSE", currentShiftOutput),
        },
        "500": internalError,
      },
    },
  },
  "/api/v1/shifts/{id}": {
    get: {
      tags: ["Shifts"],
      summary: "Read one shift's reconciliation detail",
      description:
        `Returns the shift and reconciliation, including the recorded closer and handover for a closed shift. ` +
        `Closed breakdowns use the saved figures where available. Historical snapshots may omit the separate cash reconciliation line. ` +
        `Requires ${SHIFTS_REPORT_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      parameters: [shiftPathId],
      responses: {
        "200": {
          description:
            "The shift with its reconciliation breakdown and preserved handover for a closed shift.",
          content: jsonContent(shiftDetailOutput),
        },
        "400": {
          description: "INVALID_INPUT. The path identifier is not a positive 32-bit integer.",
          content: errorContent,
        },
        "401": unauthorized,
        "403": reportForbidden,
        "404": {
          description: "SHIFT_NOT_FOUND. No cashier shift has the requested identifier.",
          content: errorContent,
        },
        "500": internalError,
      },
    },
  },
};
