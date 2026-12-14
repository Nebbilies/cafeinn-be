import { z } from "zod";
import { paginationParameters } from "../common/pagination.ts";
import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import {
  preparationDetailOutput,
  preparationFilters,
  preparationListOutput,
  prepareOutput,
  prepareRequest,
} from "../modules/preparation-queue/preparation-queue.schema.ts";

const error = z.object({
  error: z.object({
    code: z.string(),
    message: z.string(),
    orderItemId: z.int().positive().optional(),
    remainingQuantity: z.int().nonnegative().optional(),
  }),
});

function json(schema: z.ZodType, io: "input" | "output" = "output") {
  return {
    "application/json": {
      schema: z.toJSONSchema(schema, { target: "openapi-3.0", io }),
    },
  };
}

function response(description: string, schema = error as z.ZodType) {
  return { description, content: json(schema) };
}

const tags = ["Preparation queue"];
const security = [{ staffCookie: [] }];
const orderId = {
  in: "path",
  name: "orderId",
  required: true,
  schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
};
const errors = {
  400: response("INVALID_INPUT."),
  401: response("SESSION_REQUIRED."),
  403: response("FORBIDDEN or ORIGIN_REJECTED."),
  503: response("PREPARATION_SETTINGS_INVALID."),
};

export const preparationPaths = {
  "/api/v1/preparation-queue": {
    get: {
      tags,
      security,
      summary: "List orders by preparation progress",
      description:
        "Requires sales.manage. Pending orders are oldest first, including confirmed takeaway and paid orders. The prepared tab contains orders created today in Vietnam with prepared units and no units remaining. Search and service type apply to both tab counts. Table search accepts both the code and the Vietnamese or English label, for example B17, Bàn B17, or Table B17.",
      parameters: Object.entries({
        ...paginationParameters,
        ...preparationFilters.shape,
      }).map(([name, schema]) => ({
        in: "query",
        name,
        required: false,
        schema: z.toJSONSchema(schema, { target: "openapi-3.0", io: "input" }),
      })),
      responses: {
        200: response(
          "Preparation orders, filtered tab counts, pagination, and server time.",
          preparationListOutput,
        ),
        ...errors,
      },
    },
  },
  "/api/v1/preparation-queue/{orderId}": {
    get: {
      tags,
      security,
      summary: "Read the preparation progress of an order",
      description:
        "Requires sales.manage. Returns unit counts per line and the deadline based on the oldest outstanding line. A warning applies at or after the deadline.",
      parameters: [orderId],
      responses: {
        200: response("Preparation detail.", preparationDetailOutput),
        404: response("PREPARATION_ORDER_NOT_FOUND."),
        ...errors,
      },
    },
  },
  "/api/v1/preparation-queue/{orderId}/prepare": {
    post: {
      tags,
      security,
      summary: "Complete part or all of an order's remaining preparation",
      description:
        "Requires sales.manage. Send explicit positive line quantities or all: true. Use the same order-bound operation ID after a transport failure. An acknowledged duplicate should refresh the order without applying the operation again.",
      parameters: [orderId],
      requestBody: {
        required: true,
        content: {
          "application/json": {
            ...json(prepareRequest, "input")["application/json"],
            example: {
              operationId: "42:046ec427-37d5-49b2-875f-a539c65de062",
              lines: [{ orderItemId: 12, quantity: 2 }],
            },
          },
        },
      },
      responses: {
        200: response(
          "Preparation detail after a successful update.",
          prepareOutput,
        ),
        404: response("PREPARATION_ORDER_NOT_FOUND or ORDER_ITEM_NOT_FOUND."),
        409: response(
          "PREPARE_QUANTITY_INVALID, PREPARATION_ALREADY_PROCESSED, PREPARATION_OPERATION_CONFLICT, or PREPARATION_CHANGED.",
        ),
        ...errors,
      },
    },
  },
};
