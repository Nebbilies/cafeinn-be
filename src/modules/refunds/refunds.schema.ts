import { z } from "zod";
import {
  MAX_SIGNED_INT,
  MAX_UNSIGNED_INT,
  MAX_UNSIGNED_SMALLINT,
} from "../../common/constants/database-limits.constants.ts";
import { paginatedResponse, paginationQuery } from "../../common/pagination.ts";
import { positiveIntId } from "../../common/schemas/positive-int-id.schema.ts";
import {
  MAX_APPROVAL_BASIS_LENGTH,
  MAX_CANCELLATION_REASON_LENGTH,
  MAX_CANCELLATION_REQUEST_KEY_LENGTH,
  MAX_RETURNED_ITEMS,
  REFUND_SOURCE_KINDS,
  REFUND_STATUSES,
} from "./refunds.constants.ts";

const id = z.int().positive().max(MAX_SIGNED_INT);
const quantity = z.int().nonnegative();
const money = z.int().nonnegative();
const instant = z.iso.datetime();
const orderStatus = z.enum(["OPEN", "PAID", "CANCELLED"]);
const refundStatus = z.enum(REFUND_STATUSES);
const refundSourceKind = z.enum(REFUND_SOURCE_KINDS);
const paymentMethod = z.enum(["CASH", "BANK_TRANSFER"]);
const transactionKind = z.enum(["COLLECTION", "REFUND"]);
const transactionStatus = z.enum([
  "PENDING",
  "SUCCEEDED",
  "RECONCILIATION_REQUIRED",
  "RETURNED",
]);

const resourceId = positiveIntId.transform(Number);

/** Path identifier of the order targeted by a cancellation endpoint. */
export const orderCancellationOrderId = resourceId;

/** Path identifier of the order item targeted by an item cancellation. */
export const itemCancellationItemId = resourceId;

/** Path identifier of a refund request. */
export const refundRequestId = resourceId;

function trimmedText(maxLength: number, description: string) {
  return z.string().trim().min(1).max(maxLength).describe(description);
}

const reason = trimmedText(
  MAX_CANCELLATION_REASON_LENGTH,
  "Mandatory cancellation reason; surrounding whitespace is trimmed.",
);

const refundReason = trimmedText(
  MAX_CANCELLATION_REASON_LENGTH,
  "Mandatory refund reason; surrounding whitespace is trimmed.",
);

const approvalBasis = trimmedText(
  MAX_APPROVAL_BASIS_LENGTH,
  "Mandatory approver decision basis; surrounding whitespace is trimmed.",
);

const requestKey = z
  .string()
  .min(1)
  .max(MAX_CANCELLATION_REQUEST_KEY_LENGTH)
  .refine((value) => value === value.trim())
  .describe("Optional client request key without leading or trailing whitespace.")
  .optional();

export const returnedItemDto = z.strictObject({
  orderItemId: id,
  quantity: z.int().min(1).max(MAX_UNSIGNED_SMALLINT),
});

const returnedItemsInput = z
  .array(returnedItemDto)
  .max(MAX_RETURNED_ITEMS)
  .refine(
    (items) => new Set(items.map((item) => item.orderItemId)).size === items.length,
    { message: "returnedItems must contain unique orderItemId values." },
  );

export const itemCancellationInput = z.strictObject({
  quantity: z.int().min(1).max(MAX_UNSIGNED_SMALLINT),
  reason,
  requestKey,
});

export const orderCancelInput = z.strictObject({ reason });

export const createRefundRequestInput = z.strictObject({
  allocationId: id,
  amount: z.int().min(1).max(MAX_UNSIGNED_INT),
  reason: refundReason,
  returnedItems: returnedItemsInput.optional(),
  requestKey,
});

export const refundDecisionInput = z.strictObject({ approvalBasis });

export const refundListQuery = paginationQuery
  .extend({
    status: refundStatus.optional(),
    allocationId: resourceId.optional(),
    orderId: resourceId.optional(),
    sourceKind: refundSourceKind.optional(),
  })
  .strict();

export const itemCancellationRequestDto = z.strictObject({
  id,
  orderId: id,
  orderItemId: id,
  employeeId: id.nullable(),
  quantity: z.int().positive().max(MAX_UNSIGNED_SMALLINT),
  reason: z.string(),
  createdAt: instant,
});

export const cancelledOrderItemDto = z.strictObject({
  id,
  orderId: id,
  menuItemId: id,
  quantity,
  preparedQuantity: quantity,
  cancelledQuantity: quantity,
  remainingQuantity: quantity,
  unitPrice: money,
  lineTotal: money,
});

export const cancelledOrderAmountsDto = z.strictObject({
  orderId: id,
  status: orderStatus,
  itemsAmount: money,
  surchargeAmount: money,
  roomCharge: money,
  totalAmount: money,
  paidAmount: money,
  refundedAmount: money,
  dueAmount: money,
});

export const createdRefundSummaryDto = z.strictObject({
  id,
  allocationId: id,
  amount: money,
  reason: z.string(),
  status: refundStatus,
  requestedById: id.nullable(),
  returnedItems: z.array(returnedItemDto).nullable(),
  createdAt: instant,
});

export const itemCancellationOutput = z.strictObject({
  cancellation: itemCancellationRequestDto,
  item: cancelledOrderItemDto,
  order: cancelledOrderAmountsDto,
  refundRequests: z.array(createdRefundSummaryDto),
  replayed: z.boolean(),
});

export const orderCancellationOutput = z.strictObject({
  orderId: id,
  status: z.literal("CANCELLED"),
  reason: z.string(),
  cancelledAt: instant,
});

const employeeSummaryDto = z.strictObject({
  id,
  fullName: z.string(),
});

export const refundRequestDto = z.strictObject({
  id,
  allocationId: id,
  amount: money,
  reason: z.string(),
  status: refundStatus,
  returnedItems: z.array(returnedItemDto).nullable(),
  targetSource: z.strictObject({
    kind: refundSourceKind,
    orderId: id.nullable(),
    orderCode: z.string().nullable(),
    eventSurchargeId: id.nullable(),
    roomRentalId: id.nullable(),
  }),
  originalCollection: z.strictObject({
    transactionId: id,
    method: paymentMethod,
    kind: transactionKind,
    status: transactionStatus,
    transactionAmount: money,
    allocationAmount: money,
    bankReference: z.string().nullable(),
    collectedAt: instant,
  }),
  balance: z.strictObject({
    allocationAmount: money,
    completedRefundAmount: money,
    reservedRefundAmount: money,
    refundableAmount: money,
  }),
  requestedBy: employeeSummaryDto.nullable(),
  reviewer: employeeSummaryDto.nullable(),
  approvalBasis: z.string().nullable(),
  approvedAt: instant.nullable(),
  refundTransactionId: id.nullable(),
  createdAt: instant,
  updatedAt: instant,
});

export const createRefundRequestOutput = refundRequestDto.extend({
  replayed: z.boolean(),
});

export const refundRequestListOutput = paginatedResponse(refundRequestDto);

export type ReturnedItem = z.infer<typeof returnedItemDto>;
export type ItemCancellationInput = z.infer<typeof itemCancellationInput>;
export type OrderCancelInput = z.infer<typeof orderCancelInput>;
export type CreateRefundRequestInput = z.infer<typeof createRefundRequestInput>;
export type RefundDecisionInput = z.infer<typeof refundDecisionInput>;
export type RefundListQuery = z.infer<typeof refundListQuery>;
export type ItemCancellationOutput = z.infer<typeof itemCancellationOutput>;
export type OrderCancellationOutput = z.infer<typeof orderCancellationOutput>;
export type CreatedRefundSummaryDto = z.infer<typeof createdRefundSummaryDto>;
export type RefundRequestDto = z.infer<typeof refundRequestDto>;
export type CreateRefundRequestOutput = z.infer<typeof createRefundRequestOutput>;
export type RefundRequestListOutput = z.infer<typeof refundRequestListOutput>;
