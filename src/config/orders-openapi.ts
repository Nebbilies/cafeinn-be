import { z } from "zod";
import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { ORDERS_MANAGE_PERMISSION } from "../modules/orders/orders.constants.ts";
import {
  openOrderOutput,
  orderDto,
} from "../modules/orders/orders.schema.ts";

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
  description: `FORBIDDEN requires ${ORDERS_MANAGE_PERMISSION}.`,
  content: errorContent,
};
const internalError = {
  description: "INTERNAL_ERROR. Details are withheld.",
  content: errorContent,
};

const tags = ["Orders"];
const security = [{ staffCookie: [] }];

function contextParameter(name: "tableId" | "rentalId", description: string) {
  return {
    in: "query",
    name,
    required: false,
    description,
    schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
  } as const;
}

const orderPathId = {
  in: "path",
  name: "id",
  required: true,
  schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
} as const;

const contextDescription =
  "Supply exactly one context. tableId looks up a dining table; rentalId follows the study-room transfer chain to its current stay.";

export const orderPaths = {
  "/api/v1/orders/open": {
    get: {
      tags,
      security,
      summary: "Find the open order for a dining table or study-room rental",
      description:
        `Returns the OPEN order currently serving the context and its full server-computed detail, or null when the context has none. ` +
        `Orders that are already PAID or CANCELLED are never returned, so the caller can start a new order for the same context. ` +
        `Exactly one of tableId or rentalId is required: supplying neither, both, a non-positive or non-integer value, or an unknown query key ` +
        `answers 400 INVALID_INPUT. A rentalId resolves through the rentals transfer chain, so an order attached to an earlier stay of the ` +
        `same chain still matches after a room move. The read uses one RepeatableRead snapshot and writes nothing. ` +
        `Requires ${ORDERS_MANAGE_PERMISSION}.`,
      parameters: [
        contextParameter("tableId", `Dining table identifier. ${contextDescription}`),
        contextParameter("rentalId", `Study-room rental identifier. ${contextDescription}`),
      ],
      responses: {
        "200": {
          description:
            "The open order for the context, or null when no order is open.",
          content: jsonContent(openOrderOutput),
        },
        "400": {
          description:
            "INVALID_INPUT. Supply exactly one of tableId or rentalId as a positive 32-bit integer and no other query key.",
          content: errorContent,
        },
        "401": unauthorized,
        "403": forbidden,
        "500": internalError,
      },
    },
  },
  "/api/v1/orders/{id}": {
    get: {
      tags,
      security,
      summary: "Read one order with its monetary breakdown and lines",
      description:
        `Returns the addressed order with its service context, shift, monetary breakdown, assigned event surcharges, room-charge summaries, ` +
        `and lines ordered by ascending identifier. itemsAmount nets cancelled quantities, surchargeAmount sums the surcharges assigned to the order, ` +
        `roomCharge sums the rentals whose charge order this is, totalAmount is their sum, paidAmount is net succeeded collections allocated through ` +
        `any of those sources, and dueAmount is totalAmount - paidAmount floored at zero. Each line reports preparedQuantity, cancelledQuantity, ` +
        `remainingQuantity (quantity - preparedQuantity - cancelledQuantity), the derived status PENDING, PREPARED, or CANCELLED, and lineTotal ` +
        `(quantity - cancelledQuantity) * unitPrice. Orders without lines still report their surcharge and room-charge amounts with items: []. ` +
        `The read uses one RepeatableRead snapshot and writes nothing. Requires ${ORDERS_MANAGE_PERMISSION}.`,
      parameters: [orderPathId],
      responses: {
        "200": {
          description:
            "The order with its three-source breakdown, money sources, and preparation counts.",
          content: jsonContent(orderDto),
        },
        "400": {
          description: "INVALID_INPUT. The path identifier is not a positive 32-bit integer.",
          content: errorContent,
        },
        "401": unauthorized,
        "403": forbidden,
        "404": {
          description: "ORDER_NOT_FOUND. No order has the requested identifier.",
          content: errorContent,
        },
        "500": internalError,
      },
    },
  },
};
