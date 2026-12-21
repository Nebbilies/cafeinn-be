import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { PAYMENTS_MANAGE_PERMISSION } from "../modules/payments/payments.constants.ts";
import {
  cashCollectionInput,
  cashCollectionOutput,
  paymentSourcesOutput,
  qrIntentInput,
  qrIntentOutput,
} from "../modules/payments/payments.schema.ts";
import { errorResponses, jsonContent } from "./openapi-helpers.ts";

const tags = ["Payments"];
const security = [{ staffCookie: [] }];

const paymentSourcesPath = "/api/v1/orders/{orderId}/payment-sources";
const cashCollectionPath = "/api/v1/orders/{orderId}/payments/cash";
const qrIntentPath = "/api/v1/orders/{orderId}/payments/qr-intents";

export const paymentPaths = {
  [paymentSourcesPath]: {
    get: {
      tags,
      security,
      summary: "Read an order's payable breakdown by source",
      description:
        `Returns an order's payable breakdown in integer VND across item money, each attached event surcharge, ` +
        `and each attached room rental charge, together with confirmed (SUCCEEDED COLLECTION) allocations, ` +
        `completed refunds, and remaining due per source. Completed refunds are reported separately and never ` +
        `re-open a settled source's due amount. All amounts share one RepeatableRead snapshot and nothing is written. ` +
        `Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      parameters: [
        {
          in: "path",
          name: "orderId",
          required: true,
          description: "Positive 32-bit identifier of the order.",
          schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
        },
      ],
      responses: {
        "200": {
          description: "Per-source payable breakdown for the order in integer VND.",
          content: jsonContent(paymentSourcesOutput),
        },
        ...errorResponses([400, 401, 403, 404, 500], {
          400: "INVALID_INPUT. The order identifier is not a positive 32-bit integer.",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `FORBIDDEN requires ${PAYMENTS_MANAGE_PERMISSION}.`,
          404: "ORDER_NOT_FOUND. No order has the requested identifier.",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
  [cashCollectionPath]: {
    post: {
      tags,
      security,
      summary: "Collect cash against an order's payable sources",
      description:
        `Collects cash in integer VND against one or more sources of an order (\`orderId\`, \`eventSurchargeId\`, or \`roomRentalId\`). ` +
        `Allocations must target exactly one source each, sum to \`amount\`, and not exceed each source's remaining due. ` +
        `Cash collection requires any open cashier shift, a non-cancelled order, remaining due greater than zero, and ` +
        `\`cashTendered >= amount\`. The succeeded COLLECTION/CASH transaction, its allocations, the order PAID transition ` +
        `when every attached source is settled, and the \`PAYMENT_CONFIRMED\` audit row commit in one transaction. ` +
        `The response returns \`change = cashTendered - amount\` without recording change as revenue. ` +
        `Repeating \`requestKey\` with the same canonical payload returns the original committed result without writing; ` +
        `reusing it with a different payload returns 409 PAYMENT_REQUEST_CONFLICT. Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      parameters: [
        {
          in: "path",
          name: "orderId",
          required: true,
          description: "Positive 32-bit identifier of the order.",
          schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
        },
      ],
      requestBody: {
        required: true,
        content: jsonContent(cashCollectionInput, "input"),
      },
      responses: {
        "200": {
          description:
            "Replayed committed cash collection for an existing requestKey and identical payload.",
          content: jsonContent(cashCollectionOutput),
        },
        "201": {
          description:
            "Cash collection committed, with change, allocations, and updated order breakdown.",
          content: jsonContent(cashCollectionOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], {
          400: "INVALID_INPUT (malformed amount, identifier, allocation source or total) or CASH_INSUFFICIENT (cashTendered < amount).",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${PAYMENTS_MANAGE_PERMISSION}.`,
          404: "ORDER_NOT_FOUND. No order has the requested identifier.",
          409: "SHIFT_NOT_OPEN, ORDER_CANCELLED, ORDER_ALREADY_PAID, PAYMENT_EXCEEDS_DUE (allocation exceeds a source's remaining due), or PAYMENT_REQUEST_CONFLICT (requestKey reused with a different payload).",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
  [qrIntentPath]: {
    post: {
      tags,
      security,
      summary: "Create a VietQR bank-transfer payment intent for an order",
      description:
        `Creates a PENDING COLLECTION/BANK_TRANSFER transaction with a dynamic EMVCo NAPAS 247 VietQR payload ` +
        `for one order in integer VND. When \`amount\` is omitted the intent covers the order's remaining due; ` +
        `an explicit positive \`amount\` must not exceed that due. The intent records the current open shift, ` +
        `the order code as transfer content, and an expiry of \`PAYMENT_QR_TTL_SECONDS\` from creation. ` +
        `It never marks the order PAID and never writes payment allocations. ` +
        `Requires an open cashier shift, a non-cancelled unpaid order, and configured VietQR bank BIN and ` +
        `account number; missing or invalid QR configuration returns 503 PAYMENT_QR_UNAVAILABLE. ` +
        `Repeating \`requestKey\` with the same canonical payload returns the original intent without writing; ` +
        `reusing it with a different payload or a different payment flow returns 409 PAYMENT_REQUEST_CONFLICT. ` +
        `Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      parameters: [
        {
          in: "path",
          name: "orderId",
          required: true,
          description: "Positive 32-bit identifier of the order.",
          schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
        },
      ],
      requestBody: {
        required: true,
        content: jsonContent(qrIntentInput, "input"),
      },
      responses: {
        "200": {
          description:
            "Replayed pending QR payment intent for an existing requestKey and identical payload.",
          content: jsonContent(qrIntentOutput),
        },
        "201": {
          description:
            "Created pending bank-transfer QR payment intent with its VietQR payload and expiry.",
          content: jsonContent(qrIntentOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500, 503], {
          400: "INVALID_INPUT (malformed requestKey or amount, or non-integer orderId).",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${PAYMENTS_MANAGE_PERMISSION}.`,
          404: "ORDER_NOT_FOUND. No order has the requested identifier.",
          409: "SHIFT_NOT_OPEN, ORDER_CANCELLED, ORDER_ALREADY_PAID, PAYMENT_EXCEEDS_DUE (explicit amount exceeds remaining due), or PAYMENT_REQUEST_CONFLICT (requestKey reused with a different payload or payment flow).",
          500: "INTERNAL_ERROR. Details are withheld.",
          503: "PAYMENT_QR_UNAVAILABLE. VietQR bank BIN or account number is not configured validly.",
        }),
      },
    },
  },
};
