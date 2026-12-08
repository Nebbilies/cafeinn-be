import { z } from "zod";
import {
  REPORTS_MANAGE_PERMISSION,
  REPORTS_READ_PERMISSION,
} from "../common/constants/permissions.constants.ts";
import {
  paginatedResponse,
  paginationParameters,
} from "../common/pagination.ts";
import { calendarDate } from "../common/schemas/calendar-date.schema.ts";
import { resourceIdValue } from "../common/schemas/resource-id.schema.ts";
import {
  createReportSchema,
  expenseSummaryOutput,
  reportListParameters,
  reportOutput,
  reportSummaryOutput,
  revenueSummaryOutput,
} from "../modules/profit-reports/profit-reports.schema.ts";

const error = z.strictObject({
  error: z.strictObject({ code: z.string(), message: z.string() }),
});
const errors: Record<number, string> = {
  400: "INVALID_INPUT. Invalid dates, filters, identifier or report confirmations.",
  401: "SESSION_REQUIRED.",
  403: "FORBIDDEN or ORIGIN_REJECTED.",
  404: "PROFIT_REPORT_NOT_FOUND.",
  409: "REPORT_VERSION_CONFLICT, REPORT_VERSION_LIMIT, REPORT_EXPENSES_CHANGED, REPORT_EXPENSE_EVIDENCE_REQUIRED, REPORT_DATA_INCOMPLETE, REPORT_REVENUE_CHANGED, REPORT_REVENUE_UNVERIFIED or REPORT_SNAPSHOT_UNAVAILABLE.",
  422: "REPORT_PERIOD_TOO_LARGE or REPORT_AMOUNT_OUT_OF_RANGE.",
  500: "INTERNAL_ERROR.",
};

function json(schema: z.ZodType, io: "input" | "output") {
  return {
    "application/json": {
      schema: z.toJSONSchema(schema, { target: "openapi-3.0", io }),
    },
  };
}

function operation(
  summary: string,
  description: string,
  options: {
    permission: string;
    status?: 200 | 201;
    errors?: number[];
    id?: boolean;
    output?: z.ZodType;
    csv?: boolean;
  },
) {
  const responses: Record<number, unknown> = {
    [options.status ?? 200]: {
      description: summary,
      ...(options.csv
        ? { headers: { "Content-Disposition": { schema: { type: "string" } } } }
        : {}),
      content: options.csv
        ? { "text/csv": { schema: { type: "string" } } }
        : json(options.output ?? reportOutput, "output"),
    },
  };
  for (const code of [400, 401, 403, ...(options.errors ?? []), 500])
    responses[code] = {
      description: errors[code],
      content: json(error, "output"),
    };
  return {
    tags: ["Profit reports"],
    summary,
    description: `${description} Requires ${options.permission}.`,
    security: [{ staffCookie: [] }],
    responses,
    ...(options.id && {
      parameters: [
        {
          in: "path",
          name: "id",
          required: true,
          schema: z.toJSONSchema(resourceIdValue, { target: "openapi-3.0" }),
        },
      ],
    }),
  };
}

export const profitReportPaths = {
  "/api/v1/profit-reports": {
    get: {
      ...operation(
        "List profit reports",
        "Lists saved versions. Date filters bound the saved report dates.",
        {
          permission: REPORTS_READ_PERMISSION,
          output: paginatedResponse(reportSummaryOutput),
        },
      ),
      parameters: Object.entries({
        ...paginationParameters,
        ...reportListParameters,
      }).map(([name, schema]) => ({
        in: "query",
        name,
        required: false,
        schema: z.toJSONSchema(schema, { target: "openapi-3.0", io: "input" }),
      })),
    },
    post: {
      ...operation(
        "Create a provisional profit report",
        "Creates a saved version for the inclusive Vietnam date range. Confirm expenses and A–D with their respective summary digests and a reconciliation note. Unconfirmed or unsupported lines remain missing. A confirmed, empty line is saved as zero with NO_ACTIVITY.",
        {
          permission: REPORTS_MANAGE_PERMISSION,
          status: 201,
          errors: [409, 422],
        },
      ),
      requestBody: {
        required: true,
        content: json(createReportSchema, "input"),
      },
    },
  },
  "/api/v1/profit-reports/expense-summary": {
    get: {
      ...operation(
        "Read period expense subtotals",
        "Returns recorded amounts and confirmation digests for the inclusive range.",
        {
          permission: REPORTS_MANAGE_PERMISSION,
          errors: [422],
          output: expenseSummaryOutput,
        },
      ),
      parameters: ["fromDate", "toDate"].map((name) => ({
        in: "query",
        name,
        required: true,
        schema: z.toJSONSchema(calendarDate, { target: "openapi-3.0" }),
      })),
    },
  },
  "/api/v1/profit-reports/revenue-summary": {
    get: {
      ...operation(
        "Read period revenue and deduction subtotals",
        "Returns recorded A–D amounts, evidence issues and confirmation digests for the inclusive Vietnam date range. Confirm a line only after verifying coverage for the entire period. Recorded amounts can be partial when evidence is missing.",
        { permission: REPORTS_MANAGE_PERMISSION, errors: [422], output: revenueSummaryOutput },
      ),
      parameters: ["fromDate", "toDate"].map((name) => ({
        in: "query",
        name,
        required: true,
        schema: z.toJSONSchema(calendarDate, { target: "openapi-3.0" }),
      })),
    },
  },
  "/api/v1/profit-reports/{id}": {
    get: operation(
      "View a saved report version",
      "Returns stored lines and the revenue and expense evidence captured with the version.",
      { permission: REPORTS_READ_PERMISSION, id: true, errors: [404, 409] },
    ),
  },
  "/api/v1/profit-reports/{id}/check": {
    post: operation(
      "Check a completed report",
      "Requires complete saved data and matching revenue and expense evidence. Generate a new version if source evidence has changed. A repeated check returns the checked version.",
      {
        permission: REPORTS_MANAGE_PERMISSION,
        id: true,
        errors: [404, 409, 422],
      },
    ),
  },
  "/api/v1/profit-reports/{id}/export": {
    get: operation(
      "Export a saved report version",
      "Returns a CSV of the selected version and records the export action.",
      {
        permission: REPORTS_READ_PERMISSION,
        id: true,
        errors: [404, 409],
        csv: true,
      },
    ),
  },
};
