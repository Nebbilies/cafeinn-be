import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { CANCELLATIONS_MANAGE_PERMISSION } from "../modules/refunds/refunds.constants.ts";
import {
  itemCancellationInput,
  itemCancellationOutput,
  orderCancelInput,
  orderCancellationOutput,
} from "../modules/refunds/refunds.schema.ts";
import { errorResponses, jsonContent } from "./openapi-helpers.ts";

const tags = ["Refunds"];
const security = [{ staffCookie: [] }];

function pathId(name: "orderId" | "itemId", description: string) {
  return {
    in: "path",
    name,
    required: true,
    description,
    schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
  };
}

const itemCancellationPath =
  "/api/v1/orders/{orderId}/items/{itemId}/cancellations";
const orderCancelPath = "/api/v1/orders/{orderId}/cancel";

export const refundPaths = {
  [itemCancellationPath]: {
    post: {
      tags,
      security,
      summary: "Cancel an unserved quantity of an order item",
      description:
        `Cancels a positive quantity of an unserved line on an order that is not CANCELLED. ` +
        `The order row is locked FOR UPDATE first and the item row next. The requested quantity must not exceed ` +
        `\`quantity - preparedQuantity - cancelledQuantity\`; over-cancel and any attempt to cancel prepared portions ` +
        `answer 409 ITEM_CANCEL_EXCEEDS_REMAINING. The original OrderItem row is preserved: cancelledQuantity increases, ` +
        `the remaining quantity leaves the preparation queue automatically, and the order total is recomputed through ` +
        `the orders seam. Attached event surcharge and room rental charges are never altered. The cancellation records ` +
        `the acting employee, quantity, trimmed reason, optional requestKey, and timestamp, and writes an ITEM_CANCELLED ` +
        `audit entry. Repeating the same requestKey with the same order, item, quantity, and reason returns the original ` +
        `cancellation with 200 replayed true without double-decrementing; reusing the key for another payload answers ` +
        `409 ITEM_CANCELLATION_REQUEST_CONFLICT. Requires ${CANCELLATIONS_MANAGE_PERMISSION}.`,
      parameters: [
        pathId("orderId", "Positive 32-bit identifier of the order."),
        pathId("itemId", "Positive 32-bit identifier of the order item."),
      ],
      requestBody: {
        required: true,
        content: jsonContent(itemCancellationInput, "input"),
      },
      responses: {
        "201": {
          description:
            "The item quantity was cancelled and the order reports the recomputed totals.",
          content: jsonContent(itemCancellationOutput),
        },
        "200": {
          description:
            "An identical requestKey and payload replayed the committed item cancellation without double-decrementing.",
          content: jsonContent(itemCancellationOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], {
          400: `INVALID_INPUT. Path identifiers must be positive 32-bit integers; the body requires a positive 16-bit integer quantity, a non-empty trimmed reason up to 255 characters, and an optional requestKey of 1 to 128 characters without leading or trailing whitespace.`,
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${CANCELLATIONS_MANAGE_PERMISSION}.`,
          404: "ORDER_NOT_FOUND or ORDER_ITEM_NOT_FOUND.",
          409: "ORDER_CANCELLED when the order is cancelled, ITEM_CANCEL_EXCEEDS_REMAINING when the quantity exceeds the remaining unserved quantity (prepared portions cannot be cancelled here), or ITEM_CANCELLATION_REQUEST_CONFLICT when requestKey is reused with a different payload.",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
  [orderCancelPath]: {
    post: {
      tags,
      security,
      summary: "Cancel an uncollected open order",
      description:
        `Cancels an entire OPEN order that has no succeeded collection on the order or its attached event surcharges or ` +
        `room rentals. The order row is locked FOR UPDATE, the trimmed reason is mandatory, the status transitions to ` +
        `CANCELLED, and a RECORD_UPDATED audit entry records the before/after status and reason. Already cancelled ` +
        `orders answer 409 ORDER_CANCELLED; orders with any succeeded collection answer 409 ORDER_HAS_COLLECTIONS and must ` +
        `use refund requests; a non-OPEN order without collections answers 409 ORDER_NOT_OPEN. Cancellation itself never ` +
        `releases a dining table, ends a study-room rental, or closes a cashier shift; because the order is no longer OPEN, ` +
        `a subsequent explicit table release succeeds. Requires ${CANCELLATIONS_MANAGE_PERMISSION}.`,
      parameters: [pathId("orderId", "Positive 32-bit identifier of the order.")],
      requestBody: {
        required: true,
        content: jsonContent(orderCancelInput, "input"),
      },
      responses: {
        "200": {
          description: "The order transitioned to CANCELLED.",
          content: jsonContent(orderCancellationOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], {
          400: "INVALID_INPUT. The path identifier must be a positive 32-bit integer and the body requires a non-empty trimmed reason up to 255 characters.",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${CANCELLATIONS_MANAGE_PERMISSION}.`,
          404: "ORDER_NOT_FOUND. No order has the requested identifier.",
          409: "ORDER_CANCELLED when the order is already cancelled, ORDER_HAS_COLLECTIONS when any succeeded collection exists on the order or its charges, or ORDER_NOT_OPEN when the order is not OPEN.",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
} as const;
