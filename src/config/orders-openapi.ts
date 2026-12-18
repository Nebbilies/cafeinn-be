import { z } from "zod";
import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { ORDERS_MANAGE_PERMISSION } from "../modules/orders/orders.constants.ts";
import {
  openOrderOutput,
  orderDto,
  orderEntryInput,
  orderEntryOutput,
  orderItemEditInput,
  orderItemsInput,
  orderItemsOutput,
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

const orderItemPathId = {
  in: "path",
  name: "itemId",
  required: true,
  schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
} as const;

const contextDescription =
  "Supply exactly one context. tableId looks up a dining table; rentalId follows the study-room transfer chain to its current stay.";

const orderEntryOperation = {
  tags,
  security,
  summary: "Enter a counter order for dine-in, study-room, or takeaway service",
  description:
    `Enters one counter order during an open cashier shift for exactly one of three service contexts. ` +
    `DINE_IN requires diningTableId and no roomRentalId: the request locks the table, asserts the table and its area are live and ACTIVE, ` +
    `and occupies the table before any order write. STUDY_ROOM requires roomRentalId and no diningTableId: the request locks the active rental, ` +
    `follows its room-transfer chain, and never checks the rental out. TAKEAWAY accepts neither context identifier and always creates a new order. ` +
    `Consecutive DINE_IN requests for the same table and STUDY_ROOM requests for the same rental chain reuse the existing OPEN order and insert each provided line ` +
    `as a new OrderItem row; after the prior order is PAID, a new OPEN order starts without modifying the paid order, and no table or rental is ever released by order entry. ` +
    `Every provided menu item is validated and locked through the menu seam, so an item that is out of stock, discontinued, or deleted rolls the whole request back as ` +
    `409 MENU_ITEM_UNAVAILABLE, and each new line snapshots the current unit price. The order total is recomputed from its items, assigned event surcharges, and room charges. ` +
    `Order creation is audited as ORDER_CREATED and each add-on round as ORDER_ITEMS_CHANGED with before/after line details. ` +
    `An empty lines array is valid, so a fee-only, room-only, or takeaway-only order needs no menu line. ` +
    `A client requestId makes the write idempotent: replaying the same requestId and payload returns the original order with created false and adds no lines, while reusing the requestId ` +
    `with a different payload answers 409 ORDER_REQUEST_CONFLICT. TAKEAWAY requires requestId, and identical takeaway double submits resolve on the database idempotency key, ` +
    `so exactly one order is created and returned without taking an exclusive lock on the cashier shift. ` +
    `New lines immediately appear in the preparation queue with their own createdAt wait clock, under the dining table code or the room code of the rental chain. ` +
    `Responds 201 when this request created the order and 200 when it reused an open order or replayed the request. Requires ${ORDERS_MANAGE_PERMISSION}.`,
  requestBody: {
    required: true,
    content: jsonInputContent(orderEntryInput),
  },
  responses: {
    "201": {
      description:
        "A new OPEN order was created for the service context with the requested lines.",
      content: jsonContent(orderEntryOutput),
    },
    "200": {
      description:
        "The context's existing OPEN order was reused, or an identical requestId replayed the original response.",
      content: jsonContent(orderEntryOutput),
    },
    "400": {
      description:
        "INVALID_INPUT. The body is not one valid service variant: DINE_IN with a positive diningTableId and no roomRentalId, STUDY_ROOM with a positive roomRentalId and no diningTableId, or TAKEAWAY with a required non-empty requestId and neither context identifier. Lines need positive 16-bit integer quantities and notes up to 255 characters.",
      content: errorContent,
    },
    "401": unauthorized,
    "403": forbiddenWrite,
    "404": {
      description:
        "TABLE_NOT_FOUND when the dining table does not exist or is soft-deleted, or RENTAL_NOT_FOUND when the study-room rental does not exist.",
      content: errorContent,
    },
    "409": {
      description:
        "SHIFT_NOT_OPEN when no cashier shift is open, MENU_ITEM_UNAVAILABLE when a requested item cannot be sold, RENTAL_NOT_IN_USE when the study-room rental is already checked out, or ORDER_REQUEST_CONFLICT when the requestId already holds a different payload.",
      content: errorContent,
    },
    "422": {
      description:
        "TABLE_UNAVAILABLE when the dining table is not ACTIVE, or AREA_UNAVAILABLE when its service area is inactive or soft-deleted. Only DINE_IN entry evaluates table availability.",
      content: errorContent,
    },
    "500": internalError,
  },
};

const orderItemsOperation = {
  tags,
  security,
  summary: "Append add-on items to an open order",
  description:
    `Appends one add-on round to an existing order during an open cashier shift. The request locks the order row FOR UPDATE and refuses a missing order with ` +
    `404 ORDER_NOT_FOUND, a PAID order with 409 ORDER_ALREADY_PAID, and a CANCELLED order with 409 ORDER_NOT_OPEN. ` +
    `A paid order is collected history: append by creating a new order for the same context through POST /api/v1/orders instead. ` +
    `Every requested line is validated and locked through the menu seam, so an item that is out of stock, discontinued, or deleted rolls the whole add-on ` +
    `back as 409 MENU_ITEM_UNAVAILABLE, and every accepted line becomes a new OrderItem row even when the same menu item is already on the order. ` +
    `Earlier lines therefore keep their original unitPrice, preparedQuantity, cancelledQuantity, and createdAt, while each new line snapshots the current ` +
    `menu price and starts its own wait clock in the preparation queue. The order total is recomputed from its items, assigned event surcharges, and room ` +
    `charges, and the round is audited as ORDER_ITEMS_CHANGED with before/after line details and the acting employee. ` +
    `A client requestId makes the write idempotent per order: replaying the same requestId and payload returns the committed order with 200 and adds no lines, ` +
    `while reusing that requestId on the same order with a different payload answers 409 ORDER_REQUEST_CONFLICT. The same requestId on another order is an ` +
    `independent request. Responds 201 when this request appended the round. Requires ${ORDERS_MANAGE_PERMISSION}.`,
  parameters: [orderPathId],
  requestBody: {
    required: true,
    content: jsonInputContent(orderItemsInput),
  },
  responses: {
    "201": {
      description:
        "The round was appended as new lines and the order now reports the recomputed totals.",
      content: jsonContent(orderItemsOutput),
    },
    "200": {
      description:
        "An identical requestId replayed the committed round; no lines were added.",
      content: jsonContent(orderItemsOutput),
    },
    "400": {
      description:
        "INVALID_INPUT. The path identifier is not a positive 32-bit integer, or the body is not one non-empty lines array plus a requestId: each line needs a positive 16-bit integer quantity and notes up to 255 characters, and the requestId is 1 to 128 characters. Unknown keys are rejected.",
      content: errorContent,
    },
    "401": unauthorized,
    "403": forbiddenWrite,
    "404": {
      description: "ORDER_NOT_FOUND. No order has the requested identifier.",
      content: errorContent,
    },
    "409": {
      description:
        "ORDER_ALREADY_PAID when the order is paid, so append by creating a new order through POST /api/v1/orders; ORDER_NOT_OPEN when the order is cancelled; SHIFT_NOT_OPEN when no cashier shift is open; MENU_ITEM_UNAVAILABLE when a requested item cannot be sold; or ORDER_REQUEST_CONFLICT when the requestId already holds a different payload on this order.",
      content: errorContent,
    },
    "500": internalError,
  },
};

const orderItemEditOperation = {
  tags,
  security,
  summary: "Reduce quantity or edit notes on an unpaid open order line",
  description:
    `Corrects one line of an OPEN order during an open cashier shift. The request locks the order row first and the addressed line second, both FOR UPDATE, ` +
    `in the same order the preparation queue takes them, so a concurrent preparation write waits instead of deadlocking. A missing order answers ` +
    `404 ORDER_NOT_FOUND, a line that belongs to another order answers 404 ORDER_ITEM_NOT_FOUND, and any order that is PAID or CANCELLED answers ` +
    `409 ORDER_CHANGE_NOT_ALLOWED. At least one of quantity or notes is required, and both may be supplied together. ` +
    `A quantity may only fall: increasing it answers 409 ORDER_CHANGE_NOT_ALLOWED because an increase must go through POST /api/v1/orders/{id}/items ` +
    `so the new round captures its own price snapshot and wait clock. A quantity may never fall below preparedQuantity + cancelledQuantity, and ` +
    `quantity 0 removes a line that has no prepared or cancelled units; the order stays OPEN even when that was its last line. The endpoint never ` +
    `changes cancelledQuantity and never records ITEM_CANCELLED, because cancellation belongs to the cancellation and refund flow. ` +
    `Notes may be replaced or cleared with null only while the line has no prepared or cancelled units; editing notes on a line that already has ` +
    `prepared or cancelled units answers 409 ORDER_CHANGE_NOT_ALLOWED. ` +
    `The order total is recomputed from its items, assigned event surcharges, and room charges, and the edit is audited as ORDER_ITEMS_CHANGED with ` +
    `the line's before and after quantity and notes, a deleted flag, and the acting employee. ` +
    `A client requestId makes the write idempotent per order line: replaying the same requestId and payload returns the committed order with 200 and ` +
    `applies nothing again, while reusing that requestId on the same line with a different payload answers 409 ORDER_REQUEST_CONFLICT. The same ` +
    `requestId on another line or another order is an independent request. Requires ${ORDERS_MANAGE_PERMISSION}.`,
  parameters: [orderPathId, orderItemPathId],
  requestBody: {
    required: true,
    content: jsonInputContent(orderItemEditInput),
  },
  responses: {
    "200": {
      description:
        "The edit was applied, or an identical requestId replayed the committed result; the order reports its recomputed totals.",
      content: jsonContent(orderItemsOutput),
    },
    "400": {
      description:
        "INVALID_INPUT. A path identifier is not a positive 32-bit integer, the body supplies neither quantity nor notes, or a field is invalid: quantity is a non-negative 16-bit integer, notes is at most 255 characters or null, the requestId is 1 to 128 characters, and unknown keys are rejected.",
      content: errorContent,
    },
    "401": unauthorized,
    "403": forbiddenWrite,
    "404": {
      description:
        "ORDER_NOT_FOUND when no order has the requested identifier, or ORDER_ITEM_NOT_FOUND when the line does not belong to that order.",
      content: errorContent,
    },
    "409": {
      description:
        "ORDER_CHANGE_NOT_ALLOWED when the order is PAID or CANCELLED, the quantity increases, the quantity would fall below preparedQuantity + cancelledQuantity, or notes change on a line with prepared or cancelled units; SHIFT_NOT_OPEN when no cashier shift is open; or ORDER_REQUEST_CONFLICT when the requestId already holds a different payload on this line.",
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
  "/api/v1/orders/{id}/items": {
    post: orderItemsOperation,
  },
  "/api/v1/orders/{id}/items/{itemId}": {
    patch: orderItemEditOperation,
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
