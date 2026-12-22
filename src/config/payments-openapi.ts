import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { paginationParameters } from "../common/pagination.ts";
import {
  PAYMENTS_MANAGE_PERMISSION,
  PAYMENTS_RECONCILE_PERMISSION,
} from "../modules/payments/payments.constants.ts";
import { sePayWebhookRequestSchema } from "../modules/payments/payment-webhook.ts";
import {
  bankTransferReturnOutput,
  cashCollectionInput,
  cashCollectionOutput,
  paymentSourcesWithActivityOutput,
  paymentWebhookOutput,
  qrIntentInput,
  qrIntentOutput,
  reconcilePaymentInput,
  reconciliationListOutput,
  reconciliationResolutionOutput,
  recordBankTransferReturnInput,
} from "../modules/payments/payments.schema.ts";
import {
  errorResponses,
  jsonContent,
  queryParameters,
} from "./openapi-helpers.ts";

const tags = ["Payments"];
const security = [{ staffCookie: [] }];

export const paymentSecuritySchemes = {
  sePaySignature: {
    type: "apiKey",
    in: "header",
    name: "X-SePay-Signature",
    description:
      "HMAC-SHA256 digest formatted as `sha256=<hex>` over `<X-SePay-Timestamp>.<raw_body>` using `PAYMENT_WEBHOOK_SECRET`.",
  },
  sePayTimestamp: {
    type: "apiKey",
    in: "header",
    name: "X-SePay-Timestamp",
    description:
      "Unix timestamp in seconds used in the signed payload and enforced against `PAYMENT_WEBHOOK_MAX_DRIFT_SECONDS`.",
  },
} as const;

const paymentSourcesPath = "/api/v1/orders/{orderId}/payment-sources";
const cashCollectionPath = "/api/v1/orders/{orderId}/payments/cash";
const qrIntentPath = "/api/v1/orders/{orderId}/payments/qr-intents";
const paymentWebhookPath = "/api/v1/webhooks/payments";
const reconciliationPath = "/api/v1/payments/reconciliation";
const reconcilePath = "/api/v1/payments/{transactionId}/reconcile";
const recordReturnPath = "/api/v1/payments/{transactionId}/record-return";
const reconciliationTransactionParameter = {
  in: "path",
  name: "transactionId",
  required: true,
  description: "Positive 32-bit identifier of the reconciliation transaction.",
  schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
};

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
        `re-open a settled source's due amount. Also returns collections awaiting reconciliation and the newest ` +
        `unexpired pending QR, or the specified QR's status, including EXPIRED. The response shares one RepeatableRead snapshot. ` +
        `Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      parameters: [
        {
          in: "path",
          name: "orderId",
          required: true,
          description: "Positive 32-bit identifier of the order.",
          schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
        },
        {
          in: "query",
          name: "transactionId",
          required: false,
          description: "Optional QR transaction to track. A returned QR or one outside this order returns a null QR.",
          schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
        },
      ],
      responses: {
        "200": {
          description: "Per-source payable breakdown for the order in integer VND.",
          content: jsonContent(paymentSourcesWithActivityOutput),
        },
        ...errorResponses([400, 401, 403, 404, 500], {
          400: "INVALID_INPUT. An identifier or query parameter is invalid.",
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
            "Replayed cash collection for an existing requestKey and identical payload. Returns the original committed transaction and change alongside the order's current payment summary, which can differ from the summary at commit time.",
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
          409: "SHIFT_NOT_OPEN, ORDER_CANCELLED, ORDER_ALREADY_PAID, PAYMENT_RECONCILIATION_REQUIRED (a collection awaits reconciliation), PAYMENT_EXCEEDS_DUE (allocation exceeds a source's remaining due), or PAYMENT_REQUEST_CONFLICT (requestKey reused with a different payload).",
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
        `transfer content identifying the order and intent, and an expiry of \`PAYMENT_QR_TTL_SECONDS\` from creation. ` +
        `It never marks the order PAID and never writes payment allocations. ` +
        `Requires an open cashier shift, a non-cancelled unpaid order, and configured VietQR bank BIN and ` +
        `account number; missing or invalid QR configuration returns 503 PAYMENT_QR_UNAVAILABLE. ` +
        `Repeating \`requestKey\` with the same canonical payload returns the original intent without writing unless the transfer was returned. ` +
        `A returned intent, a different payload, or a different payment flow returns 409 PAYMENT_REQUEST_CONFLICT on key reuse. ` +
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
            "Replayed QR payment intent for an existing requestKey and identical payload, with its current status.",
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
          409: "SHIFT_NOT_OPEN, ORDER_CANCELLED, ORDER_ALREADY_PAID, PAYMENT_RECONCILIATION_REQUIRED (a collection awaits reconciliation), PAYMENT_EXCEEDS_DUE (explicit amount exceeds remaining due), or PAYMENT_REQUEST_CONFLICT (requestKey reused after return or with a different payload or payment flow).",
          500: "INTERNAL_ERROR. Details are withheld.",
          503: "PAYMENT_QR_UNAVAILABLE. VietQR bank BIN or account number is not configured validly.",
        }),
      },
    },
  },
  [paymentWebhookPath]: {
    post: {
      tags,
      security: [{ sePaySignature: [], sePayTimestamp: [] }],
      summary: "Ingest an authenticated SePay-compatible bank-transfer webhook",
      description:
        `Verifies the raw request body using \`X-SePay-Signature\` (\`sha256=<hex>\`) and \`X-SePay-Timestamp\` ` +
        `over \`<timestamp>.<raw_body>\` with HMAC-SHA256 before any database access. ` +
        `Mounted outside browser origin checks with a 64 KiB raw JSON body limit. ` +
        `Non-incoming transfers (\`transferType !== "in"\`) are ignored with 200 \`{"success": true}\` and no writes, before \`referenceCode\` and \`transferAmount\` are validated. ` +
        `Duplicate \`referenceCode\` deliveries are idempotent no-ops returning 200 \`{"success": true}\`. ` +
        `Exact matches against an active PENDING bank-transfer intent first store bank evidence on that intent, then settle it in the open cashier shift, allocate across remaining unpaid order sources, ` +
        `mark the order PAID when all sources settle, and record a \`PAYMENT_CONFIRMED\` audit row without releasing tables, rooms, or items. ` +
        `Unmatched, mismatched, expired, no-open-shift, already-paid, cancelled, or unapplied transfers remain \`RECONCILIATION_REQUIRED\` ` +
        `with a \`PAYMENT_MISMATCH\` audit row and still returns 200 \`{"success": true}\` so the processor stops retrying.`,
      requestBody: {
        required: true,
        content: jsonContent(sePayWebhookRequestSchema, "input"),
      },
      responses: {
        "200": {
          description:
            "Authenticated webhook accepted (confirmed, ignored outgoing transfer, duplicate reference, or recorded for reconciliation).",
          content: jsonContent(paymentWebhookOutput),
        },
        ...errorResponses([400, 401, 413, 500], {
          400: "INVALID_INPUT. Valid signature over malformed JSON or invalid webhook payload fields.",
          401: "WEBHOOK_AUTH_FAILED. Missing or unconfigured secret, malformed headers, stale timestamp, or invalid HMAC signature.",
          413: "REQUEST_TOO_LARGE. Request body exceeds 64 KiB.",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
  [reconciliationPath]: {
    get: {
      tags,
      security,
      summary: "List payment transactions requiring manual reconciliation",
      description:
        `Returns a paginated newest-first list of \`RECONCILIATION_REQUIRED\` transactions with ` +
        `their method, amount, bank reference, transfer content, recorded shift, reconciliation note, ` +
        `and timestamps. The total count and page rows share one \`RepeatableRead\` snapshot, and ` +
        `\`createdAt\` descending with the unique transaction \`id\` descending keeps pages stable. ` +
        `Requires ${PAYMENTS_RECONCILE_PERMISSION} or reports.read.`,
      parameters: queryParameters(paginationParameters, {
        page: "One-based page number. Defaults to 1.",
        pageSize: "Page size from 1 to 50. Defaults to 10.",
      }),
      responses: {
        "200": {
          description:
            "One snapshot-stable page of RECONCILIATION_REQUIRED transactions.",
          content: jsonContent(reconciliationListOutput),
        },
        ...errorResponses([400, 401, 403, 500], {
          400: "INVALID_INPUT. Malformed or unknown pagination query parameter.",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `FORBIDDEN without ${PAYMENTS_RECONCILE_PERMISSION} or reports.read.`,
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
  [reconcilePath]: {
    post: {
      tags,
      security,
      summary: "Resolve one reconciliation case manually",
      description:
        `Resolves one \`RECONCILIATION_REQUIRED\` collection transaction by attaching it to the supplied ` +
        `payable source allocations and recording a mandatory reconciliation note. Allocations must target ` +
        `distinct sources, sum to the transaction amount, and not exceed each source's remaining due. ` +
        `Locks follow the shared payment order: open shift shared lock when open, payment transaction row, ` +
        `allocated room rental rows ascending, then target order rows ascending. Bank-transfer reconciliation always requires ` +
        `an open cashier shift and stamps \`receivedInShiftId\` from that open shift so closed shifts are never mutated; ` +
        `cash reconciliation preserves an existing \`receivedInShiftId\` and requires an open shift only when null. Works uniformly ` +
        `for \`CASH\` and \`BANK_TRANSFER\` cases. A successful resolution transitions the transaction to ` +
        `\`SUCCEEDED\`, saves the note, writes allocations, marks fully settled target orders \`PAID\`, and ` +
        `writes the \`PAYMENT_CONFIRMED\` audit row in the same transaction without releasing tables or ` +
        `rooms or marking items prepared. Concurrent or repeated resolution returns 409. ` +
        `Requires ${PAYMENTS_RECONCILE_PERMISSION}.`,
      parameters: [reconciliationTransactionParameter],
      requestBody: {
        required: true,
        content: jsonContent(reconcilePaymentInput, "input"),
      },
      responses: {
        "200": {
          description:
            "Resolved SUCCEEDED transaction with its allocations and fully paid order IDs.",
          content: jsonContent(reconciliationResolutionOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], {
          400: "INVALID_INPUT (malformed identifier, blank or over-255 note, invalid or duplicate allocation, allocation source outside the target order, or allocations not summing to the transaction amount).",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${PAYMENTS_RECONCILE_PERMISSION}.`,
          404: "PAYMENT_TRANSACTION_NOT_FOUND. No transaction has the requested identifier.",
          409: "SHIFT_NOT_OPEN (null-shift case with no open cashier shift), PAYMENT_NOT_RECONCILABLE (not an unresolved, unallocated collection), ORDER_CANCELLED, ORDER_ALREADY_PAID (a target order is already PAID), or PAYMENT_EXCEEDS_DUE (allocation exceeds a source's remaining due).",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
  [recordReturnPath]: {
    post: {
      tags,
      security,
      summary: "Record a bank transfer returned outside CafeInn",
      description:
        `Records a full return already completed through the bank. Requires ${PAYMENTS_RECONCILE_PERMISSION}. ` +
        `Only unresolved bank collections with an incoming bank reference and no allocations can be marked RETURNED. ` +
        `The original transfer evidence stays in the ledger. The return reference and staff actor are recorded in the audit log. ` +
        `CafeInn does not initiate a bank transfer or change the amount due. An order can accept new payments when all linked cases are closed. ` +
        `No open shift is required. Repeated or concurrent resolution returns 409.`,
      parameters: [reconciliationTransactionParameter],
      requestBody: {
        required: true,
        content: jsonContent(recordBankTransferReturnInput, "input"),
      },
      responses: {
        "200": {
          description: "Bank return recorded and reconciliation case closed.",
          content: jsonContent(bankTransferReturnOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], {
          400: "INVALID_INPUT. Malformed transaction ID or return reference.",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${PAYMENTS_RECONCILE_PERMISSION}.`,
          404: "PAYMENT_TRANSACTION_NOT_FOUND. No transaction has the requested identifier.",
          409: "PAYMENT_NOT_RECONCILABLE. No unresolved, unallocated bank collection with a bank reference.",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
};
