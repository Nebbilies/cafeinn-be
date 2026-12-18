import { z } from "zod";
import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { ORDERS_MANAGE_PERMISSION } from "../modules/orders/orders.constants.ts";
import {
  openOrderOutput,
  orderDto,
  orderEntryInput,
  orderEntryOutput,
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

/** Request bodies describe what a caller may send, so omit output defaults from `required`. */
function jsonInputContent(schema: z.ZodType) {
  return {
    "application/json": {
      schema: z.toJSONSchema(schema, { target: "openapi-3.0", io: "input" }),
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
const forbiddenWrite = {
  description: `FORBIDDEN requires ${ORDERS_MANAGE_PERMISSION}. A mutation from an untrusted origin answers 403 ORIGIN_REJECTED before authentication.`,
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

const orderEntryOperation = {
  tags,
  security,
  summary: "Enter a dine-in order at the counter",
  description:
    `Enters one counter order for a dining table during an open cashier shift. The request locks the table, asserts the table and its area are live and ACTIVE, ` +
    `and occupies the table before any order write. Consecutive requests for the same table reuse its existing OPEN order and insert each provided line as a new OrderItem row; ` +
    `after the prior order is PAID, a new OPEN order starts without modifying the paid order. The table is never released by order entry. ` +
    `Every provided menu item is validated and locked through the menu seam, so an item that is out of stock, discontinued, or deleted rolls the whole request back as ` +
    `409 MENU_ITEM_UNAVAILABLE, and each new line snapshots the current unit price. The order total is recomputed from its items, assigned event surcharges, and room charges. ` +
    `Order creation is audited as ORDER_CREATED and each add-on round as ORDER_ITEMS_CHANGED with before/after line details. ` +
    `An empty lines array creates a valid fee-only order. ` +
    `A client requestId makes the write idempotent: replaying the same requestId and payload returns the original order with created false and adds no lines, while reusing the requestId ` +
    `with a different payload answers 409 ORDER_REQUEST_CONFLICT. Concurrent identical submissions resolve on the database idempotency key, never on a session lock. ` +
    `New lines immediately appear in the preparation queue with their own createdAt wait clock. ` +
    `Responds 201 when this request created the order and 200 when it reused an open order or replayed the request. Requires ${ORDERS_MANAGE_PERMISSION}.`,
  requestBody: {
    required: true,
    content: jsonInputContent(orderEntryInput),
  },
  responses: {
    "201": {
      description:
        "A new OPEN order was created for the dining table with the requested lines.",
      content: jsonContent(orderEntryOutput),
    },
    "200": {
      description:
        "The dining table's existing OPEN order was reused, or an identical requestId replayed the original response.",
      content: jsonContent(orderEntryOutput),
    },
    "400": {
      description:
        "INVALID_INPUT. The body is not a DINE_IN entry with a positive diningTableId, no roomRentalId, lines of positive 16-bit integer quantities, and notes up to 255 characters.",
      content: errorContent,
    },
    "401": unauthorized,
    "403": forbiddenWrite,
    "404": {
      description: "TABLE_NOT_FOUND. The dining table does not exist or is soft-deleted.",
      content: errorContent,
    },
    "409": {
      description:
        "SHIFT_NOT_OPEN when no cashier shift is open, MENU_ITEM_UNAVAILABLE when a requested item cannot be sold, or ORDER_REQUEST_CONFLICT when the requestId already holds a different payload.",
      content: errorContent,
    },
    "422": {
      description:
        "TABLE_UNAVAILABLE when the dining table is not ACTIVE, or AREA_UNAVAILABLE when its service area is inactive or soft-deleted.",
      content: errorContent,
    },
    "500": internalError,
  },
};

export const orderPaths = {
  "/api/v1/orders": {
    post: orderEntryOperation,
  },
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
