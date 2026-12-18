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
        `Opens the single cashier shift with the acting employee as the responsible cashier. ` +
        `The drawer starts from the latest closed shift's counted cash plus the non-negative opening cash adjustment, ` +
        `or from zero plus the adjustment on the first shift ever. Opening links the predecessor through previousShiftId, ` +
        `records the adjustment as a non-revenue drawer movement, and copies no orders or prior collections. ` +
        `Requires ${SHIFTS_MANAGE_PERMISSION}.`,
      security: [{ staffCookie: [] }],
      requestBody: {
        required: false,
        content: {
          "application/json": {
            schema: z.toJSONSchema(openShiftSchema, {
              target: "openapi-3.0",
              io: "input",
            }),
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
            "INVALID_INPUT. The opening cash adjustment is negative, not a whole number, or outside 0..2147483647.",
          content: errorContent,
        },
        "401": unauthorized,
        "403": forbidden,
        "409": {
          description:
            "SHIFT_ALREADY_OPEN when a shift is already open or a racing open commits first. SHIFT_WRITE_CONFLICT when the drawer write lock cannot be acquired in time.",
          content: errorContent,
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
        `Records a valid non-sales drawer cash movement (thu chi hợp lệ) as CASH_IN or CASH_OUT against the open shift. ` +
        `The amount is a positive whole number inside unsigned 32-bit bounds, and the trimmed reason is mandatory. ` +
        `The movement changes expected cash only: it creates no sales order or payment transaction. ` +
        `The drawer lock serializes the write with close, so a movement cannot land on a closed shift. ` +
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
          },
        },
      },
      responses: {
        "201": {
          description: "The drawer cash movement is recorded on the open shift.",
          content: jsonContent(shiftCashMovementOutput),
        },
        "400": {
          description:
            "INVALID_INPUT. kind must be CASH_IN or CASH_OUT, amount must be 1..4294967295, and reason must be non-blank and at most 255 characters.",
          content: errorContent,
        },
        "401": unauthorized,
        "403": forbidden,
        "409": {
          description:
            "SHIFT_NOT_OPEN when no shift is open. SHIFT_WRITE_CONFLICT when the drawer write lock cannot be acquired in time.",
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
        `Returns the open shift with its opening balance, live expected cash, cash and bank-transfer movement breakdowns, ` +
        `drawer cash movements, and the pending handover list. ` +
        `expectedCash is openingBalance + succeeded CASH collections - succeeded CASH refunds + CASH_IN - CASH_OUT. ` +
        `Bank transfers are reported separately and excluded from expectedCash; PENDING and RECONCILIATION_REQUIRED ` +
        `transactions never enter it. Reads use one consistent snapshot and write nothing. ` +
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
        `Returns the latest closed shift's counted cash and the handover summary preserved on its SHIFT_CLOSED audit row, ` +
        `next to the live pending handover list. previousCountedCash is zero when no shift has ever closed. ` +
        `Works whether or not a shift is currently open and mutates no order, room rental, refund request, or payment transaction. ` +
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
        `Closes the addressed open shift by recording the physical counted cash and, for any non-zero difference, a required explanation. ` +
        `expectedCash is recomputed inside the close transaction from the live ledger and drawer movements as openingBalance + succeeded CASH ` +
        `collections - succeeded CASH refunds + CASH_IN - CASH_OUT; bank transfers never enter it, and the signed difference is countedCash - expectedCash. ` +
        `The pending handover list (open orders, active room rentals with collected and remaining amounts, unresolved refund requests, and ` +
        `RECONCILIATION_REQUIRED transactions) is captured into the SHIFT_CLOSED audit details without changing any order, room rental, refund request, ` +
        `or payment transaction, and the next shift does not have to be open first. countedCash becomes the next shift's opening handover figure. ` +
        `Repeating the same payload on a closed shift returns the stored close result without a second SHIFT_CLOSED audit row when a complete stored snapshot exists; different values or a missing/invalid stored snapshot return 409 SHIFT_ALREADY_CLOSED. ` +
        `The drawer lock serializes concurrent closes, and any failure rolls back to an open shift. ` +
        `This endpoint addresses a shift by ID, so SHIFT_NOT_OPEN is not raised here: it stays enforced by the open-shift seam and by drawer ` +
        `movements for collections, refunds, and cash movements attempted after a close. ` +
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
            "INVALID_INPUT. countedCash must be 0..4294967295, explanation must be at most 255 characters, and a non-zero difference requires a non-blank explanation.",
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
            "SHIFT_ALREADY_CLOSED when the addressed shift is closed with different values or lacks a valid stored SHIFT_CLOSED snapshot to replay. SHIFT_WRITE_CONFLICT when the drawer write lock cannot be acquired in time.",
          content: errorContent,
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
        `Returns the addressed shift with its responsible employee, predecessor, open and close instants, opening balance, and opening cash adjustment, ` +
        `plus the succeeded cash collections and refunds, bank-transfer collections and refunds, valid drawer CASH_IN and CASH_OUT totals with their movement rows, ` +
        `and expectedCash. A closed shift reports countedCash, the signed difference countedCash - expectedCash, its explanation, and the handover summary preserved ` +
        `on its SHIFT_CLOSED audit row; an open shift reports the live running totals with countedCash, difference, closedAt, and handover as null. ` +
        `Reads use one consistent snapshot and write nothing. ` +
        `Requires ${SHIFTS_REPORT_PERMISSION}; it grants no drawer control.`,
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
