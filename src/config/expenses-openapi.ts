import { z } from "zod";
import { EXPENSES_MANAGE_PERMISSION } from "../common/constants/permissions.constants.ts";
import {
  paginatedResponse,
  paginationParameters,
} from "../common/pagination.ts";
import { resourceIdValue } from "../common/schemas/resource-id.schema.ts";
import {
  cancelExpenseSchema,
  createExpenseSchema,
  expenseListParameters,
  expenseOutput,
  patchExpenseSchema,
} from "../modules/expenses/expenses.schema.ts";

const error = z.strictObject({
  error: z.strictObject({ code: z.string(), message: z.string() }),
});

const errors: Record<number, string> = {
  400: "INVALID_INPUT. Invalid dates, identifiers, revisions or request data.",
  401: "SESSION_REQUIRED. Missing or expired staff session.",
  403: `FORBIDDEN requires ${EXPENSES_MANAGE_PERMISSION}. ORIGIN_REJECTED rejects foreign-origin writes.`,
  404: "EXPENSE_NOT_FOUND.",
  409: "EXPENSE_SOURCE_CONFLICT, EXPENSE_SOURCE_IMMUTABLE or EXPENSE_STATE_CONFLICT.",
  500: "INTERNAL_ERROR. Details are withheld.",
};

function content(schema: z.ZodType, io: "input" | "output") {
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
    id?: boolean;
    body?: z.ZodType;
    status?: 200 | 201;
    output?: z.ZodType;
    errors?: number[];
  } = {},
) {
  const responses: Record<number, unknown> = {
    [options.status ?? 200]: {
      description: summary,
      content: content(options.output ?? expenseOutput, "output"),
    },
  };
  for (const status of [400, 401, 403, ...(options.errors ?? []), 500]) {
    responses[status] = {
      description: errors[status],
      content: content(error, "output"),
    };
  }
  return {
    tags: ["Expenses"],
    summary,
    description: `${description} Requires ${EXPENSES_MANAGE_PERMISSION}.`,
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
    ...(options.body && {
      requestBody: { required: true, content: content(options.body, "input") },
    }),
  };
}

export const expensePaths = {
  "/api/v1/expenses": {
    get: {
      ...operation(
        "List period expenses",
        "Filters by inclusive recognition dates, category and cancellation status. Equal recognition dates are ordered by ID.",
        { output: paginatedResponse(expenseOutput) },
      ),
      parameters: Object.entries({
        ...paginationParameters,
        ...expenseListParameters,
      }).map(([name, schema]) => ({
        in: "query",
        name,
        required: false,
        schema: z.toJSONSchema(schema, { target: "openapi-3.0", io: "input" }),
      })),
    },
    post: operation(
      "Record an expense allocation",
      "Specify the allocation end date and the receipt date for a monthly statement when applicable. The server calculates the recognition date. A November statement received in early December is recognized on December 31.",
      {
        body: createExpenseSchema,
        status: 201,
        errors: [409],
      },
    ),
  },
  "/api/v1/expenses/{id}": {
    get: operation(
      "View an expense allocation",
      "Returns active, canceled and legacy records by ID.",
      { id: true, errors: [404] },
    ),
    patch: operation(
      "Correct an expense allocation",
      "Requires the current revision, a reason and at least one change. Established source codes are immutable. Attach a source code and period end when correcting a legacy expense.",
      {
        id: true,
        body: patchExpenseSchema,
        errors: [404, 409],
      },
    ),
  },
  "/api/v1/expenses/{id}/cancel": {
    post: operation(
      "Cancel an expense allocation",
      "Requires the current revision and a reason. The record and its source code remain reserved after cancellation.",
      {
        id: true,
        body: cancelExpenseSchema,
        errors: [404, 409],
      },
    ),
  },
};
