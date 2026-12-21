import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { PAYMENTS_MANAGE_PERMISSION } from "../modules/payments/payments.constants.ts";
import { paymentSourcesOutput } from "../modules/payments/payments.schema.ts";
import { errorResponses, jsonContent } from "./openapi-helpers.ts";

const tags = ["Payments"];
const security = [{ staffCookie: [] }];

const paymentSourcesPath = "/api/v1/orders/{orderId}/payment-sources";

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
};
