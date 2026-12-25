import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { paginationParameters } from "../common/pagination.ts";
import {
  DISPLAY_SESSION_TOKEN_HEX_LENGTH,
  PAYMENTS_MANAGE_PERMISSION,
  PAYMENTS_RECONCILE_PERMISSION,
} from "../modules/payments/payments.constants.ts";
import { sePayWebhookRequestSchema } from "../modules/payments/payment-webhook.ts";
import {
  bankTransferReturnOutput,
  buildReceiptDeliveryInput,
  cashCollectionInput,
  cashCollectionOutput,
  createDisplaySessionInput,
  displayProjectionDto,
  displaySessionOutput,
  displaySessionStateDto,
  paymentSourcesWithActivityOutput,
  paymentWebhookOutput,
  qrIntentInput,
  qrIntentOutput,
  receiptDeliveryOutput,
  receiptEmailValue,
  receiptOutput,
  reconcilePaymentInput,
  reconciliationListOutput,
  reconciliationResolutionOutput,
  recordBankTransferReturnInput,
  updateDisplaySessionInput,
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
const displaySessionsPath = "/api/v1/payments/display-sessions";
const displaySessionPath = "/api/v1/payments/display-sessions/{sessionId}";
const rotateDisplaySessionPath =
  "/api/v1/payments/display-sessions/{sessionId}/rotate";
const closeDisplaySessionPath =
  "/api/v1/payments/display-sessions/{sessionId}/close";
const publicDisplayPath = "/api/v1/public/display/{token}";
const receiptPath = "/api/v1/payments/{transactionId}/receipt";
const reprintReceiptPath =
  "/api/v1/payments/{transactionId}/receipt/reprint";
const deliverReceiptPath =
  "/api/v1/payments/{transactionId}/receipt/deliver";

function transactionIdParameter(description: string) {
  return {
    in: "path",
    name: "transactionId",
    required: true,
    description,
    schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
  };
}

const reconciliationTransactionParameter = transactionIdParameter(
  "Positive 32-bit identifier of the reconciliation transaction.",
);

const displaySessionParameter = {
  in: "path",
  name: "sessionId",
  required: true,
  description: "UUID identifier of the customer display session.",
  schema: { type: "string", format: "uuid" },
};

const receiptTransactionParameter = transactionIdParameter(
  "Positive 32-bit identifier of the payment transaction.",
);

const displayTokenParameter = {
  in: "path",
  name: "token",
  required: true,
  description:
    `Opaque ${DISPLAY_SESSION_TOKEN_HEX_LENGTH}-character lowercase hexadecimal display token.`,
  schema: {
    type: "string",
    pattern: `^[0-9a-f]{${DISPLAY_SESSION_TOKEN_HEX_LENGTH}}$`,
  },
};

const SESSION_REQUIRED_DESCRIPTION =
  "SESSION_REQUIRED. Missing or expired staff session.";
const MANAGED_FORBIDDEN_DESCRIPTION =
  `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${PAYMENTS_MANAGE_PERMISSION}.`;
const INTERNAL_ERROR_DESCRIPTION = "INTERNAL_ERROR. Details are withheld.";

/** OpenAPI-safe delivery input built from the shared schema without the email transform. */
const receiptDeliveryInputOpenApi = buildReceiptDeliveryInput(receiptEmailValue);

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
        {
          in: "query",
          name: "includeReceiptEvidence",
          required: false,
          description: "Requires transactionId. Include confirmedRentalIds for a successful QR on this order.",
          schema: { type: "string", enum: ["true"] },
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
  [displaySessionsPath]: {
    post: {
      tags,
      security,
      summary: "Create a customer display session for an order",
      description:
        `Creates an ephemeral customer display session for one order and payment method, auditing ` +
        `\`RECORD_CREATED\` without the raw token and returning the session token alongside the live ` +
        `guest projection built from the same RepeatableRead order snapshot. Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      requestBody: {
        required: true,
        content: jsonContent(createDisplaySessionInput, "input"),
      },
      responses: {
        "201": {
          description:
            "Created display session with its token, expiry, lifecycle state, and guest projection.",
          content: jsonContent(displaySessionOutput),
        },
        ...errorResponses([400, 401, 403, 404, 500], {
          400: "INVALID_INPUT. Malformed orderId or payment method.",
          401: SESSION_REQUIRED_DESCRIPTION,
          403: MANAGED_FORBIDDEN_DESCRIPTION,
          404: "ORDER_NOT_FOUND. No order has the requested identifier.",
          500: INTERNAL_ERROR_DESCRIPTION,
        }),
      },
    },
  },
  [displaySessionPath]: {
    patch: {
      tags,
      security,
      summary: "Update a customer display session's order or method",
      description:
        `Changes the order, payment method, or both of an active customer display session and ` +
        `recomputes the guest projection from current ledger state. Changing the order or method ` +
        `invalidates previously created QR intents, and QR data appears only when an unexpired pending ` +
        `intent matches the order's remaining amount for a BANK_TRANSFER session. Otherwise \`qr: null\`. ` +
        `Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      parameters: [displaySessionParameter],
      requestBody: {
        required: true,
        content: jsonContent(updateDisplaySessionInput, "input"),
      },
      responses: {
        "200": {
          description: "Updated display session and recomputed guest projection.",
          content: jsonContent(displaySessionOutput),
        },
        ...errorResponses([400, 401, 403, 404, 410, 500], {
          400: "INVALID_INPUT. Malformed session ID, orderId, or payment method, or no field supplied.",
          401: SESSION_REQUIRED_DESCRIPTION,
          403: MANAGED_FORBIDDEN_DESCRIPTION,
          404: "DISPLAY_SESSION_NOT_FOUND or ORDER_NOT_FOUND.",
          410: "DISPLAY_SESSION_CLOSED or DISPLAY_SESSION_EXPIRED. The session is no longer active.",
          500: INTERNAL_ERROR_DESCRIPTION,
        }),
      },
    },
  },
  [rotateDisplaySessionPath]: {
    post: {
      tags,
      security,
      summary: "Rotate a customer display session token",
      description:
        `Replaces the display token immediately and extends the session lifetime. The previous token ` +
        `stops resolving at once; closed and expired sessions are rejected. Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      parameters: [displaySessionParameter],
      responses: {
        "200": {
          description:
            "Display session with its replacement token, refreshed expiry, and live projection.",
          content: jsonContent(displaySessionOutput),
        },
        ...errorResponses([400, 401, 403, 404, 410, 500], {
          400: "INVALID_INPUT. Malformed session ID.",
          401: SESSION_REQUIRED_DESCRIPTION,
          403: MANAGED_FORBIDDEN_DESCRIPTION,
          404: "DISPLAY_SESSION_NOT_FOUND or ORDER_NOT_FOUND.",
          410: "DISPLAY_SESSION_CLOSED or DISPLAY_SESSION_EXPIRED. The session is no longer active.",
          500: INTERNAL_ERROR_DESCRIPTION,
        }),
      },
    },
  },
  [closeDisplaySessionPath]: {
    post: {
      tags,
      security,
      summary: "Close a customer display session",
      description:
        `Closes an active customer display session and retains the closed record until expiry so paired ` +
        `guest screens receive \`410 DISPLAY_SESSION_CLOSED\`. Closing an already closed session returns ` +
        `\`410 DISPLAY_SESSION_CLOSED\`. Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      parameters: [displaySessionParameter],
      responses: {
        "200": {
          description: "Closed display session state with closedAt set.",
          content: jsonContent(displaySessionStateDto),
        },
        ...errorResponses([400, 401, 403, 404, 410, 500], {
          400: "INVALID_INPUT. Malformed session ID.",
          401: SESSION_REQUIRED_DESCRIPTION,
          403: MANAGED_FORBIDDEN_DESCRIPTION,
          404: "DISPLAY_SESSION_NOT_FOUND. No session has the requested identifier.",
          410: "DISPLAY_SESSION_CLOSED or DISPLAY_SESSION_EXPIRED. The session is already closed or has expired.",
          500: INTERNAL_ERROR_DESCRIPTION,
        }),
      },
    },
  },
  [publicDisplayPath]: {
    get: {
      tags,
      security: [],
      summary: "Read a paired guest customer display projection",
      description:
        `Reads the read-only guest display projection for an active display token supplied in the path. ` +
        `Requires no staff session; the display token is the only credential. Responses set ` +
        `\`Cache-Control: private, no-store\` and reads are rate limited per address. The projection omits ` +
        `guest contact PII, staff identifiers, session IDs, tokens, and internal notes, and exposes QR data ` +
        `only while paymentStatus is AWAITING_TRANSFER, with an active unexpired intent. ` +
        `During reconciliation, qr is null. Mutating methods return ` +
        `\`405 METHOD_NOT_ALLOWED\` with \`Allow: GET, HEAD\`.`,
      parameters: [displayTokenParameter],
      responses: {
        "200": {
          description: "Current guest-facing projection for the paired order.",
          content: jsonContent(displayProjectionDto),
        },
        ...errorResponses([400, 404, 410, 429, 500], {
          400: "INVALID_INPUT. Malformed display token.",
          404: "DISPLAY_SESSION_NOT_FOUND. Unknown or rotated display token.",
          410: "DISPLAY_SESSION_CLOSED or DISPLAY_SESSION_EXPIRED. The paired session was closed or has expired.",
          429: "RATE_LIMITED. Per-address rate limit exceeded.",
          500: INTERNAL_ERROR_DESCRIPTION,
        }),
        "405": {
          ...errorResponses([405], {
            405: "METHOD_NOT_ALLOWED. Only GET and HEAD are allowed; see the Allow header.",
          })["405"],
          headers: {
            Allow: {
              description: "Allowed HTTP methods for the guest display projection.",
              schema: { type: "string", example: "GET, HEAD" },
            },
          },
        },
      },
    },
  },
  [receiptPath]: {
    post: {
      tags,
      security,
      summary: "Issue an internal receipt for a confirmed collection",
      description:
        `Issues the original internal receipt for a confirmed SUCCEEDED COLLECTION payment transaction ` +
        `and writes a \`RECEIPT_ISSUED\` audit row in the same transaction. A duplicate receipt for the ` +
        `same transaction returns \`409 RECEIPT_EXISTS\`. Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      parameters: [receiptTransactionParameter],
      responses: {
        "201": {
          description: "Issued original internal receipt (copyKind ORIGINAL, isCopy false).",
          content: jsonContent(receiptOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], {
          400: "INVALID_INPUT. Malformed transaction ID.",
          401: SESSION_REQUIRED_DESCRIPTION,
          403: MANAGED_FORBIDDEN_DESCRIPTION,
          404: "PAYMENT_TRANSACTION_NOT_FOUND. No transaction has the requested identifier.",
          409: "TRANSACTION_NOT_CONFIRMED (not a SUCCEEDED COLLECTION) or RECEIPT_EXISTS (a receipt already exists).",
          500: INTERNAL_ERROR_DESCRIPTION,
        }),
      },
    },
    get: {
      tags,
      security,
      summary: "Read an issued internal receipt",
      description:
        `Reads the already issued original internal receipt for a payment transaction inside a ` +
        `RepeatableRead snapshot without writing an audit entry. Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      parameters: [receiptTransactionParameter],
      responses: {
        "200": {
          description: "Issued original internal receipt (copyKind ORIGINAL, isCopy false).",
          content: jsonContent(receiptOutput),
        },
        ...errorResponses([400, 401, 403, 404, 500], {
          400: "INVALID_INPUT. Malformed transaction ID.",
          401: SESSION_REQUIRED_DESCRIPTION,
          403: `FORBIDDEN without ${PAYMENTS_MANAGE_PERMISSION}.`,
          404: "RECEIPT_NOT_FOUND. No receipt exists for the requested transaction.",
          500: INTERNAL_ERROR_DESCRIPTION,
        }),
      },
    },
  },
  [reprintReceiptPath]: {
    post: {
      tags,
      security,
      summary: "Reprint an internal receipt as an audited copy",
      description:
        `Renders the existing receipt as a COPY and writes a \`RECEIPT_REPRINTED\` audit row on every ` +
        `call without creating a second receipt or payment transaction. Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      parameters: [receiptTransactionParameter],
      responses: {
        "200": {
          description: "Reprinted internal receipt copy (copyKind COPY, isCopy true).",
          content: jsonContent(receiptOutput),
        },
        ...errorResponses([400, 401, 403, 404, 500], {
          400: "INVALID_INPUT. Malformed transaction ID.",
          401: SESSION_REQUIRED_DESCRIPTION,
          403: MANAGED_FORBIDDEN_DESCRIPTION,
          404: "RECEIPT_NOT_FOUND. No receipt exists for the requested transaction.",
          500: INTERNAL_ERROR_DESCRIPTION,
        }),
      },
    },
  },
  [deliverReceiptPath]: {
    post: {
      tags,
      security,
      summary: "Deliver an internal receipt by print or email",
      description:
        `Loads and renders the existing receipt, then delivers it over PRINT (ready to print) or EMAIL ` +
        `to a trimmed, lowercased recipient address. The first successful ORIGINAL delivery renders and records ` +
        `the ORIGINAL document; later default deliveries or an explicit \`copyKind: "COPY"\` render a COPY with ` +
        `a \`RECEIPT_REPRINTED\` audit row. A default or ORIGINAL request returns \`409 RECEIPT_DELIVERY_PENDING\` ` +
        `while the original dispatch is in progress or its outcome is unconfirmed. A failed dispatch returns ` +
        `\`502 RECEIPT_DELIVERY_FAILED\` and writes no delivery audit. The original can be retried after its claim is released. ` +
        `Requires ${PAYMENTS_MANAGE_PERMISSION}.`,
      parameters: [receiptTransactionParameter],
      requestBody: {
        required: true,
        content: jsonContent(receiptDeliveryInputOpenApi, "input"),
      },
      responses: {
        "200": {
          description:
            "Receipt delivery result with the rendered receipt (ORIGINAL on the first successful ORIGINAL delivery, COPY on later default or explicit copy delivery).",
          content: jsonContent(receiptDeliveryOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500, 502], {
          400: "INVALID_INPUT. Malformed transaction ID, channel, copyKind, or recipient email.",
          401: SESSION_REQUIRED_DESCRIPTION,
          403: MANAGED_FORBIDDEN_DESCRIPTION,
          404: "RECEIPT_NOT_FOUND. No receipt exists for the requested transaction.",
          409: "RECEIPT_DELIVERY_PENDING. The original delivery is in progress or awaiting confirmation.",
          500: INTERNAL_ERROR_DESCRIPTION,
          502: "RECEIPT_DELIVERY_FAILED. Email or print dispatch failed. The receipt is preserved.",
        }),
      },
    },
  },
};
