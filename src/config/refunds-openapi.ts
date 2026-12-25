import { z } from "zod";
import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { paginationParameters } from "../common/pagination.ts";
import {
  CANCELLATIONS_MANAGE_PERMISSION,
  REFUNDS_APPROVE_PERMISSION,
  REFUNDS_EXECUTE_PERMISSIONS,
  REFUNDS_REQUEST_PERMISSION,
  REFUND_SOURCE_KINDS,
  REFUND_STATUSES,
} from "../modules/refunds/refunds.constants.ts";
import {
  createRefundRequestInput,
  createRefundRequestOutput,
  executeRefundInput,
  itemCancellationInput,
  itemCancellationOutput,
  orderCancelInput,
  orderCancellationOutput,
  reconcileRefundInput,
  refundDecisionInput,
  refundExecutionOutput,
  refundRequestDto,
  refundRequestListOutput,
} from "../modules/refunds/refunds.schema.ts";
import {
  errorResponses,
  jsonContent,
  queryParameters,
} from "./openapi-helpers.ts";

const tags = ["Refunds"];
const security = [{ staffCookie: [] }];

function pathId(name: "orderId" | "itemId" | "id", description: string) {
  return {
    in: "path",
    name,
    required: true,
    description,
    schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
  };
}

const positiveQueryId = z.int().positive().max(MAX_SIGNED_INT);

const itemCancellationPath =
  "/api/v1/orders/{orderId}/items/{itemId}/cancellations";
const orderCancelPath = "/api/v1/orders/{orderId}/cancel";
const refundsPath = "/api/v1/refunds";
const refundDetailPath = "/api/v1/refunds/{id}";
const refundApprovePath = "/api/v1/refunds/{id}/approve";
const refundRejectPath = "/api/v1/refunds/{id}/reject";
const refundExecutePath = "/api/v1/refunds/{id}/execute";
const refundReconcilePath = "/api/v1/refunds/{id}/reconcile";

const readPermissionsLabel = `${REFUNDS_REQUEST_PERMISSION} or ${REFUNDS_APPROVE_PERMISSION}`;
const executePermissionsLabel = REFUNDS_EXECUTE_PERMISSIONS.join(" or ");

function refundDecisionOperation(input: {
  summary: string;
  description: string;
  successDescription: string;
  conflictDescription: string;
}) {
  return {
    post: {
      tags,
      security,
      summary: input.summary,
      description: input.description,
      parameters: [
        pathId("id", "Positive 32-bit identifier of the refund request."),
      ],
      requestBody: {
        required: true,
        content: jsonContent(refundDecisionInput, "input"),
      },
      responses: {
        "200": {
          description: input.successDescription,
          content: jsonContent(refundRequestDto),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], {
          400: "INVALID_INPUT. The path identifier must be a positive 32-bit integer and the body requires a non-empty trimmed approvalBasis up to 255 characters.",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${REFUNDS_APPROVE_PERMISSION}.`,
          404: "REFUND_REQUEST_NOT_FOUND or PAYMENT_ALLOCATION_NOT_FOUND.",
          409: input.conflictDescription,
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  };
}

export const refundPaths = {
  [itemCancellationPath]: {
    post: {
      tags,
      security,
      summary: "Cancel an unserved quantity of an order item",
      description:
        `Cancels a positive quantity of an unserved line on an order that is not CANCELLED. ` +
        `Locks follow the global deadlock-free order (transaction -> order -> allocation -> order_item) with bounded retries. ` +
        `The requested quantity must not exceed \`quantity - preparedQuantity - cancelledQuantity\`; over-cancel and any ` +
        `attempt to cancel prepared portions answer 409 ITEM_CANCEL_EXCEEDS_REMAINING. The original OrderItem row is preserved: ` +
        `cancelledQuantity increases, the remaining quantity leaves the preparation queue automatically, and the order total is ` +
        `recomputed through the orders seam. Attached event surcharge and room rental charges are never altered. When the order ` +
        `has succeeded ORDER_ITEMS collections and net item collected money exceeds the post-cancellation items amount, ` +
        `PENDING_APPROVAL refund requests are created oldest-first up to the cancelled line value with returnedItems and ` +
        `requestedById, auditing REFUND_REQUESTED without altering or deleting the original collection ledger. When remaining ` +
        `uncancelled items still cover collected money, no refund request is created. When the cancellation leaves an OPEN ` +
        `order with collected money and every payable source settled, the order transitions to PAID so an explicit table ` +
        `release can proceed. Repeating the same requestKey with the ` +
        `same order, item, quantity, and reason returns the original cancellation and its auto-created refundRequests with 200 ` +
        `replayed true; reusing the key for another payload answers 409 ITEM_CANCELLATION_REQUEST_CONFLICT. Requires ${CANCELLATIONS_MANAGE_PERMISSION}.`,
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
            "The item quantity was cancelled, the order reports recomputed totals, and refundRequests lists any auto-created PENDING_APPROVAL refund requests.",
          content: jsonContent(itemCancellationOutput),
        },
        "200": {
          description:
            "An identical requestKey and payload replayed the committed item cancellation without double-decrementing or duplicating refund requests.",
          content: jsonContent(itemCancellationOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], {
          400: `INVALID_INPUT. Path identifiers must be positive 32-bit integers; the body requires a positive 16-bit integer quantity, a non-empty trimmed reason up to 255 characters, and an optional requestKey of 1 to 128 characters without leading or trailing whitespace.`,
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${CANCELLATIONS_MANAGE_PERMISSION}.`,
          404: "ORDER_NOT_FOUND or ORDER_ITEM_NOT_FOUND.",
          409: "ORDER_CANCELLED when the order is cancelled, ITEM_CANCEL_EXCEEDS_REMAINING when the quantity exceeds the remaining unserved quantity (prepared portions cannot be cancelled here), ITEM_CANCELLATION_REQUEST_CONFLICT when requestKey is reused with a different payload, or REFUND_BALANCE_CHANGED when concurrent collections repeatedly changed during lock acquisition.",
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
        `room rentals, no attached unpaid surcharge or room charge, and no prepared order items. The order row is locked ` +
        `FOR UPDATE, then its order items are locked in ascending ID order; attached surcharge or room charges answer ` +
        `409 ORDER_HAS_NON_ITEM_CHARGES, prepared items answer 409 ORDER_HAS_PREPARED_ITEMS, and every remaining unserved ` +
        `item has cancelledQuantity set to quantity with an ItemCancellationRequest row recorded before the order total is ` +
        `recalculated. The trimmed reason is mandatory, the status transitions to CANCELLED, and a RECORD_UPDATED audit ` +
        `entry records the before/after status and reason. Already cancelled orders answer 409 ORDER_CANCELLED; orders with ` +
        `any succeeded collection answer 409 ORDER_HAS_COLLECTIONS and must use refund requests; a non-OPEN order without ` +
        `collections answers 409 ORDER_NOT_OPEN. Cancellation itself never releases a dining table, ends a study-room ` +
        `rental, or closes a cashier shift; because the order is no longer OPEN, a subsequent explicit table release ` +
        `succeeds. Requires ${CANCELLATIONS_MANAGE_PERMISSION}.`,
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
          409: "ORDER_CANCELLED when the order is already cancelled, ORDER_HAS_COLLECTIONS when any succeeded collection exists on the order or its charges, ORDER_NOT_OPEN when the order is not OPEN, ORDER_HAS_NON_ITEM_CHARGES when an unpaid surcharge or room charge is attached, or ORDER_HAS_PREPARED_ITEMS when any item has preparedQuantity greater than zero.",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
  [refundsPath]: {
    get: {
      tags,
      security,
      summary: "List refund requests with approver evidence",
      description:
        `Returns one page of refund requests ordered newest first with a unique ID tie-breaker. Count, page rows, and ` +
        `allocation refund balance breakdowns are read from a single RepeatableRead snapshot. Each item exposes target ` +
        `source metadata, original collection transaction and method, completed refund amount, reserved amount, remaining ` +
        `refundable balance, requester, reason, status, reviewer, approval basis, and decision timestamp. Requires ${readPermissionsLabel}.`,
      parameters: queryParameters(
        {
          page: paginationParameters.page,
          pageSize: paginationParameters.pageSize,
          status: z.enum(REFUND_STATUSES),
          allocationId: positiveQueryId,
          orderId: positiveQueryId,
          sourceKind: z.enum(REFUND_SOURCE_KINDS),
        },
        {
          page: "One-based page number.",
          pageSize: "Number of refund requests per page (1 to 50).",
          status: "Filter by refund request status.",
          allocationId: "Filter by target payment allocation ID.",
          orderId: "Filter by owning order ID across item, surcharge, and room-rental allocations.",
          sourceKind: "Filter by allocation source kind.",
        },
      ),
      responses: {
        "200": {
          description: "Paginated refund requests and their evidence snapshots.",
          content: jsonContent(refundRequestListOutput),
        },
        ...errorResponses([400, 401, 403, 500], {
          400: "INVALID_INPUT. Query parameters must be valid positive integers, allowed enum values, and contain no unknown keys.",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `FORBIDDEN without ${readPermissionsLabel}.`,
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
    post: {
      tags,
      security,
      summary: "Create a refund request and reserve its balance",
      description:
        `Locks the target payment allocation and its owners in the shared deadlock-free order via the payments refund ` +
        `ledger seam, verifies the parent transaction is a SUCCEEDED COLLECTION, validates any returnedItems belong to the ` +
        `ORDER_ITEMS allocation's order and fit its sold quantity minus active and completed returns. For older orders ` +
        `without a settlement snapshot, uses the uncancelled quantity. Refuses amounts exceeding the allocation's refundable ` +
        `balance with 409 REFUND_EXCEEDS_BALANCE, atomically inserts a PENDING_APPROVAL request, and audits REFUND_REQUESTED. ` +
        `Repeating the same requestKey with the same payload replays the original request with 200 replayed true; reusing ` +
        `the key with a different payload answers 409 REFUND_REQUEST_CONFLICT. Requires ${REFUNDS_REQUEST_PERMISSION}.`,
      requestBody: {
        required: true,
        content: jsonContent(createRefundRequestInput, "input"),
      },
      responses: {
        "201": {
          description: "The refund request was created in PENDING_APPROVAL and reserved its amount.",
          content: jsonContent(createRefundRequestOutput),
        },
        "200": {
          description: "An identical requestKey and payload replayed the committed refund request without double-reserving.",
          content: jsonContent(createRefundRequestOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], {
          400: "INVALID_INPUT. allocationId must be a positive 32-bit integer, amount must be a positive 32-bit unsigned integer, reason must be non-empty trimmed text up to 255 characters, returnedItems must be unique valid ORDER_ITEMS entries within remaining returnable quantity, and requestKey must be 1 to 128 trimmed characters without the reserved item-cancel: prefix.",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${REFUNDS_REQUEST_PERMISSION}.`,
          404: "PAYMENT_ALLOCATION_NOT_FOUND. No payment allocation matches allocationId.",
          409: "TRANSACTION_NOT_CONFIRMED when the allocation is not backed by a SUCCEEDED COLLECTION, REFUND_EXCEEDS_BALANCE when amount exceeds the allocation's refundable balance, or REFUND_REQUEST_CONFLICT when requestKey is reused with a different payload.",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
  [refundDetailPath]: {
    get: {
      tags,
      security,
      summary: "Get one refund request with approver evidence",
      description:
        `Reads one refund request and its allocation refund balance breakdown inside a RepeatableRead snapshot. ` +
        `Exposes target source metadata, original collection transaction and method, completed refund amount, reserved amount, ` +
        `remaining refundable balance, requester, reason, status, reviewer, approval basis, and decision timestamp. ` +
        `Requires ${readPermissionsLabel}.`,
      parameters: [
        pathId("id", "Positive 32-bit identifier of the refund request."),
      ],
      responses: {
        "200": {
          description: "The refund request evidence snapshot.",
          content: jsonContent(refundRequestDto),
        },
        ...errorResponses([400, 401, 403, 404, 500], {
          400: "INVALID_INPUT. The path identifier must be a positive 32-bit integer.",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `FORBIDDEN without ${readPermissionsLabel}.`,
          404: "REFUND_REQUEST_NOT_FOUND or PAYMENT_ALLOCATION_NOT_FOUND.",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
  [refundApprovePath]: refundDecisionOperation({
    summary: "Approve a pending refund request",
    description:
      `Locks the allocation and refund request in the shared order, verifies the request is PENDING_APPROVAL and backed by a ` +
      `SUCCEEDED COLLECTION, records reviewerId, trimmed approvalBasis, and approvedAt, transitions to APPROVED, and audits ` +
      `REFUND_APPROVED. Decisions are final and immutable; repeated or conflicting transitions answer 409 REFUND_DECISION_FINAL. ` +
      `Requires ${REFUNDS_APPROVE_PERMISSION}.`,
    successDescription: "The refund request transitioned to APPROVED.",
    conflictDescription:
      "REFUND_DECISION_FINAL when the request is not PENDING_APPROVAL, or TRANSACTION_NOT_CONFIRMED when the underlying allocation is not a SUCCEEDED COLLECTION.",
  }),
  [refundRejectPath]: refundDecisionOperation({
    summary: "Reject a pending or failed refund request",
    description:
      `Locks the allocation and refund request in the shared order, verifies the request is PENDING_APPROVAL or FAILED, ` +
      `records reviewerId, trimmed approvalBasis, and approvedAt, transitions to REJECTED (immediately freeing the reserved ` +
      `amount), and audits REFUND_REJECTED. Decisions are final and immutable; rejecting APPROVED, REJECTED, or COMPLETED ` +
      `requests answers 409 REFUND_DECISION_FINAL. Requires ${REFUNDS_APPROVE_PERMISSION}.`,
    successDescription: "The refund request transitioned to REJECTED and released its reservation.",
    conflictDescription:
      "REFUND_DECISION_FINAL when the request is already APPROVED, REJECTED, or COMPLETED.",
  }),
  [refundExecutePath]: {
    post: {
      tags,
      security,
      summary: "Execute an approved refund request",
      description:
        `Executes an APPROVED refund request at most once inside an open cashier shift using the original collection's ` +
        `payment method and acquiring locks in the shared deadlock-free order (shift -> collection -> rental -> order -> ` +
        `allocation -> refund request). For CASH collections, execution atomically creates one SUCCEEDED REFUND ` +
        `PaymentTransaction (cashTendered null, linked to the open shift and uniquely to the request), transitions the ` +
        `request to COMPLETED, and writes REFUND_COMPLETED with transactionId, amount, returnedItems, and a unique ` +
        `revenueImpact DEDUCTION key so shift expectedCash reflects the payout immediately. For BANK_TRANSFER collections, ` +
        `execution atomically creates one PENDING REFUND PaymentTransaction (cashTendered null) while keeping the request ` +
        `APPROVED with its reservation intact and outside completed revenue until reconciled; the pending transfer appears ` +
        `in shift pending handover. Repeated calls against an already-executed APPROVED (PENDING transfer) or COMPLETED ` +
        `request replay idempotently with 200 replayed true without creating a second transaction or payout, even after the ` +
        `original shift closes; when requestKey is supplied on replay, it must match the stored requestKey and payload or ` +
        `the call answers 409 DUPLICATE_IDENTIFIER. Completing a ` +
        `surcharge or room-rental refund never releases event attendance, deletes or re-opens a rental, or re-opens a ` +
        `settled source's dueAmount. Requires ${executePermissionsLabel}.`,
      parameters: [
        pathId("id", "Positive 32-bit identifier of the refund request."),
      ],
      requestBody: {
        required: false,
        content: jsonContent(executeRefundInput, "input"),
      },
      responses: {
        "201": {
          description:
            "A refund PaymentTransaction was created and linked uniquely to the request. CASH refunds complete immediately; BANK_TRANSFER refunds stay APPROVED with a PENDING transaction.",
          content: jsonContent(refundExecutionOutput),
        },
        "200": {
          description:
            "An already-executed APPROVED (with a linked PENDING bank-transfer transaction) or COMPLETED refund request replayed idempotently without creating another payout.",
          content: jsonContent(refundExecutionOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], {
          400: "INVALID_INPUT. The path identifier must be a positive 32-bit integer, transferContent must be 1 to 255 trimmed characters, and requestKey must be 1 to 128 characters without leading or trailing whitespace.",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${executePermissionsLabel}.`,
          404: "REFUND_REQUEST_NOT_FOUND or PAYMENT_ALLOCATION_NOT_FOUND.",
          409: "SHIFT_NOT_OPEN when creating a new refund transaction and no cashier shift is open, REFUND_NOT_APPROVED when the request is not APPROVED (or is FAILED/REJECTED), TRANSACTION_NOT_CONFIRMED when the underlying allocation is not a SUCCEEDED COLLECTION, REFUND_EXCEEDS_BALANCE when the ledger reservation invariant fails, DUPLICATE_IDENTIFIER when requestKey collides with another transaction or does not match the executed refund's stored requestKey and payload, or PAYMENT_NOT_RECONCILABLE when an existing linked transaction is invalid.",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
  [refundReconcilePath]: {
    post: {
      tags,
      security,
      summary: "Reconcile a pending bank-transfer refund transaction",
      description:
        `Resolves a PENDING BANK_TRANSFER refund transaction linked to an APPROVED refund request via the shared payments ` +
        `refund ledger seam. A new SUCCEEDED outcome requires an open cashier shift and a unique trimmed bankReference up to 50 characters. It marks ` +
        `the transaction SUCCEEDED, transitions the request to COMPLETED, and writes REFUND_COMPLETED with transactionId, ` +
        `amount, returnedItems, and a unique revenueImpact DEDUCTION key in the same transaction. It retains the original ` +
        `refund shift, or uses the open shift for a refund without prior attribution. On outcome FAILED ` +
        `(requiring a non-empty trimmed reason up to 255 characters), marks the transaction RETURNED, sets the request ` +
        `FAILED, and writes a RECORD_UPDATED audit entry with the reason, transactionId, and before/after status while ` +
        `keeping the reservation intact until an approver explicitly rejects it with ${REFUNDS_APPROVE_PERMISSION}. ` +
        `Repeated identical reconcile calls return replayed true even after the cashier shift closes. Completing a refund never releases event ` +
        `attendance, deletes or re-opens a rental, or re-opens a settled source's dueAmount. Requires ${REFUNDS_APPROVE_PERMISSION}.`,
      parameters: [
        pathId("id", "Positive 32-bit identifier of the refund request."),
      ],
      requestBody: {
        required: true,
        content: jsonContent(reconcileRefundInput, "input"),
      },
      responses: {
        "200": {
          description:
            "The pending bank-transfer refund transaction was finalized (or replayed idempotently) with the requested outcome.",
          content: jsonContent(refundExecutionOutput),
        },
        ...errorResponses([400, 401, 403, 404, 409, 500], {
          400: "INVALID_INPUT. The path identifier must be a positive 32-bit integer; SUCCEEDED requires trimmed bankReference (1 to 50 chars) and optional reconciliationNote; FAILED requires trimmed reason (1 to 255 chars) and optional bankReference.",
          401: "SESSION_REQUIRED. Missing or expired staff session.",
          403: `ORIGIN_REJECTED on a foreign origin, or FORBIDDEN without ${REFUNDS_APPROVE_PERMISSION}.`,
          404: "REFUND_REQUEST_NOT_FOUND, PAYMENT_TRANSACTION_NOT_FOUND, or PAYMENT_ALLOCATION_NOT_FOUND.",
          409: "PAYMENT_NOT_RECONCILABLE when the request has no linked PENDING bank-transfer refund transaction or conflicts with a finalized state, DUPLICATE_IDENTIFIER when bankReference is already recorded on another transaction, REFUND_NOT_APPROVED when the request is not APPROVED, REFUND_DECISION_FINAL when a failed request was already rejected, or SHIFT_NOT_OPEN on a new SUCCEEDED outcome without an open cashier shift.",
          500: "INTERNAL_ERROR. Details are withheld.",
        }),
      },
    },
  },
} as const;
