import { z } from "zod";
import {
  MAX_SIGNED_INT,
  MAX_UNSIGNED_INT,
} from "../../common/constants/database-limits.constants.ts";
import {
  paginatedResponse,
  paginationQuery,
} from "../../common/pagination.ts";
import { positiveIntId } from "../../common/schemas/positive-int-id.schema.ts";
import {
  DISPLAY_PAYMENT_STATUSES,
  DISPLAY_SESSION_STATUSES,
  DISPLAY_SESSION_TOKEN_HEX_LENGTH,
  INTERNAL_RECEIPT_DISCLAIMER,
  INTERNAL_RECEIPT_LABEL,
  MAX_BANK_REFERENCE_LENGTH,
  MAX_RECEIPT_EMAIL_LENGTH,
  MAX_RECONCILIATION_NOTE_LENGTH,
  RECEIPT_COPY_KINDS,
  RECEIPT_DELIVERY_CHANNELS,
} from "./payments.constants.ts";

const id = z.int().positive().max(MAX_SIGNED_INT);
const money = z.int().nonnegative();
const positiveMoney = z.int().positive().max(MAX_UNSIGNED_INT);
const instant = z.iso.datetime();
const MAX_REQUEST_KEY_LENGTH = 128;
const MAX_CASH_ALLOCATIONS = 100;
const MAX_RECONCILIATION_ALLOCATIONS = 100;

const requestKeyValue = z
  .string()
  .min(1)
  .max(MAX_REQUEST_KEY_LENGTH)
  .refine((value) => value === value.trim())
  .describe("Client request key without leading or trailing whitespace.");

/** Path identifier of the order whose payable sources are read. */
export const paymentOrderId = positiveIntId.transform(Number);

/** Path identifier of the payment transaction being reconciled. */
export const paymentTransactionId = positiveIntId.transform(Number);

export const paymentSourcesQuery = z.strictObject({
  transactionId: paymentTransactionId.optional(),
  includeReceiptEvidence: z.literal("true").optional(),
}).refine(
  ({ transactionId, includeReceiptEvidence }) =>
    includeReceiptEvidence === undefined || transactionId !== undefined,
  { path: ["includeReceiptEvidence"], message: "Receipt evidence requires a QR transaction ID." },
);
export type PaymentSourcesQuery = z.infer<typeof paymentSourcesQuery>;

export type PaymentAllocationSource = {
  orderId?: number;
  eventSurchargeId?: number;
  roomRentalId?: number;
};

/** Stable key identifying the single payable source targeted by an allocation. */
export function paymentAllocationSourceKey(
  allocation: PaymentAllocationSource,
): string {
  if (allocation.orderId !== undefined) return `order:${allocation.orderId}`;
  if (allocation.eventSurchargeId !== undefined) {
    return `surcharge:${allocation.eventSurchargeId}`;
  }
  return `rental:${allocation.roomRentalId ?? 0}`;
}

export const itemPaymentSourceDto = z.strictObject({
  source: z.literal("ORDER_ITEMS"),
  orderId: id,
  amount: money,
  collectedAmount: money,
  refundedAmount: money,
  dueAmount: money,
});

export const eventSurchargePaymentSourceDto = z.strictObject({
  source: z.literal("EVENT_SURCHARGE"),
  eventSurchargeId: id,
  checkInId: id,
  unitPrice: money,
  amount: money,
  collectedAmount: money,
  refundedAmount: money,
  dueAmount: money,
});

export const roomRentalPaymentSourceDto = z.strictObject({
  source: z.literal("ROOM_RENTAL"),
  roomRentalId: id,
  roomId: id,
  checkedInAt: instant,
  checkedOutAt: instant.nullable(),
  amount: money,
  collectedAmount: money,
  refundedAmount: money,
  dueAmount: money,
});

export const paymentSourcesOutput = z.strictObject({
  orderId: id,
  orderCode: z.string(),
  status: z.enum(["OPEN", "PAID", "CANCELLED"]),
  serviceType: z.enum(["DINE_IN", "STUDY_ROOM", "TAKEAWAY"]),
  currency: z.literal("VND"),
  totalAmount: money,
  collectedAmount: money,
  refundedAmount: money,
  dueAmount: money,
  sources: z.strictObject({
    items: itemPaymentSourceDto,
    eventSurcharges: z.array(eventSurchargePaymentSourceDto),
    roomRentals: z.array(roomRentalPaymentSourceDto),
  }),
});

export const cashAllocationInput = z
  .strictObject({
    orderId: id.optional(),
    eventSurchargeId: id.optional(),
    roomRentalId: id.optional(),
    amount: positiveMoney,
  })
  .refine(
    (allocation) =>
      Number(allocation.orderId !== undefined) +
        Number(allocation.eventSurchargeId !== undefined) +
        Number(allocation.roomRentalId !== undefined) ===
      1,
    { message: "An allocation must target exactly one payable source." },
  );

export const cashCollectionInput = z
  .strictObject({
    requestKey: requestKeyValue,
    amount: positiveMoney,
    cashTendered: positiveMoney,
    allocations: z
      .array(cashAllocationInput)
      .min(1)
      .max(MAX_CASH_ALLOCATIONS),
  })
  .refine(
    (input) =>
      input.allocations.reduce(
        (total, allocation) => total + allocation.amount,
        0,
      ) === input.amount,
    { message: "Allocations must sum to the collection amount." },
  );

export const cashAllocationOutput = z.strictObject({
  id,
  amount: money,
  orderId: id.nullable(),
  eventSurchargeId: id.nullable(),
  roomRentalId: id.nullable(),
});

export const cashTransactionOutput = z.strictObject({
  id,
  kind: z.literal("COLLECTION"),
  method: z.literal("CASH"),
  status: z.literal("SUCCEEDED"),
  amount: positiveMoney,
  cashTendered: positiveMoney,
  change: money,
  receivedInShiftId: id,
  targetOrderId: id,
  requestKey: z.string(),
  createdAt: instant,
  allocations: z.array(cashAllocationOutput),
});

export const cashCollectionOutput = z.strictObject({
  transactionId: id,
  transaction: cashTransactionOutput,
  change: money,
  order: paymentSourcesOutput,
  replayed: z.boolean(),
});

export const qrIntentInput = z.strictObject({
  requestKey: requestKeyValue,
  amount: positiveMoney.optional(),
});

export const qrIntentOutput = z.strictObject({
  transactionId: id,
  orderId: id,
  orderCode: z.string(),
  amount: positiveMoney,
  status: z.enum(["PENDING", "SUCCEEDED", "RECONCILIATION_REQUIRED"]),
  transferContent: z.string(),
  qrPayload: z.string(),
  expiresAt: instant,
});

export const paymentSourcesWithActivityOutput = paymentSourcesOutput.extend({
  qrIntent: qrIntentOutput.extend({
    status: z.enum(["PENDING", "SUCCEEDED", "RECONCILIATION_REQUIRED", "EXPIRED"]),
    confirmedRentalIds: z.array(id).optional().describe(
      "Present only for a successful QR when receipt evidence was requested. Lists rentals with a positive allocation from this transaction.",
    ),
  }).nullable(),
  reconciliationTransactions: z.array(z.strictObject({
    transactionId: id,
    method: z.enum(["CASH", "BANK_TRANSFER"]),
    amount: positiveMoney,
  })),
});

export const paymentWebhookOutput = z.strictObject({
  success: z.literal(true),
});

export const reconciliationQuery = paginationQuery.strict();

export const reconciliationItemOutput = z.strictObject({
  transactionId: id,
  method: z.enum(["CASH", "BANK_TRANSFER"]),
  amount: positiveMoney,
  bankReference: z.string().nullable(),
  transferContent: z.string().nullable(),
  receivedInShiftId: id.nullable(),
  reconciliationNote: z.string().nullable(),
  createdAt: instant,
  updatedAt: instant,
});

export const reconciliationListOutput = paginatedResponse(
  reconciliationItemOutput,
);

function distinctAllocationSources(
  allocations: readonly CashAllocationInput[],
): boolean {
  const keys = new Set(allocations.map(paymentAllocationSourceKey));
  return keys.size === allocations.length;
}

export const reconcilePaymentInput = z
  .strictObject({
    reconciliationNote: z
      .string()
      .trim()
      .min(1)
      .max(MAX_RECONCILIATION_NOTE_LENGTH),
    allocations: z
      .array(cashAllocationInput)
      .min(1)
      .max(MAX_RECONCILIATION_ALLOCATIONS),
  })
  .refine((input) => distinctAllocationSources(input.allocations), {
    path: ["allocations"],
    message: "Allocations must target distinct sources.",
  });

export const reconciliationResolutionOutput = reconciliationItemOutput.extend({
  status: z.literal("SUCCEEDED"),
  receivedInShiftId: id,
  reconciliationNote: z.string(),
  allocations: z.array(cashAllocationOutput),
  fullyPaidOrderIds: z.array(id),
});

export const recordBankTransferReturnInput = z.strictObject({
  returnReference: z.string().trim().min(1).max(MAX_BANK_REFERENCE_LENGTH)
    .describe("Bank reference for the completed full return."),
});

export const bankTransferReturnOutput = recordBankTransferReturnInput.extend({
  transactionId: id,
  status: z.literal("RETURNED"),
});

/** Payment method shared by customer display sessions and receipt output. */
export const paymentMethodSchema = z.enum(["CASH", "BANK_TRANSFER"]);

/** UUID value of a customer display session, shared by path and response schemas. */
export const displaySessionIdValue = z
  .uuid()
  .describe("UUID identifier of a customer display session.");

/** Path identifier of a customer display session, normalized to lowercase. */
export const displaySessionId = displaySessionIdValue.transform((value) =>
  value.toLowerCase(),
);

/** Path token presented by a paired guest-facing display screen. */
export const displayToken = z
  .string()
  .regex(new RegExp(`^[0-9a-f]{${DISPLAY_SESSION_TOKEN_HEX_LENGTH}}$`))
  .describe("Opaque 64-character lowercase hexadecimal display token.");

export const displaySessionStatus = z.enum(DISPLAY_SESSION_STATUSES);
export const displayPaymentStatus = z.enum(DISPLAY_PAYMENT_STATUSES);

export const createDisplaySessionInput = z.strictObject({
  orderId: id,
  method: paymentMethodSchema,
});

export const updateDisplaySessionInput = z
  .strictObject({
    orderId: id.optional(),
    method: paymentMethodSchema.optional(),
  })
  .refine(
    (input) => input.orderId !== undefined || input.method !== undefined,
    { message: "Provide orderId, method, or both." },
  );

export const displayOrderLineDto = z.strictObject({
  orderItemId: id,
  menuItemName: z.string(),
  quantity: z.int().nonnegative(),
  unitPrice: money,
  lineTotal: money,
});

export const displaySurchargeLineDto = z.strictObject({
  eventSurchargeId: id,
  unitPrice: money,
  amount: money,
});

export const displayRoomChargeLineDto = z.strictObject({
  roomRentalId: id,
  roomCode: z.string(),
  roomName: z.string(),
  checkedInAt: instant,
  checkedOutAt: instant.nullable(),
  amount: money,
});

export const displayQrDto = z.strictObject({
  transactionId: id,
  amount: positiveMoney,
  transferContent: z.string(),
  qrPayload: z.string(),
  expiresAt: instant,
});

/**
 * Read-only guest-facing projection derived from the order and payment ledger.
 * Strictly excludes guest contact PII and exposes QR data only when the
 * selected method is `BANK_TRANSFER` with an active unexpired pending intent.
 */
export const displayProjectionDto = z.strictObject({
  orderId: id,
  orderCode: z.string(),
  serviceType: z.enum(["DINE_IN", "STUDY_ROOM", "TAKEAWAY"]),
  method: paymentMethodSchema,
  paymentStatus: displayPaymentStatus,
  currency: z.literal("VND"),
  items: z.array(displayOrderLineDto),
  surcharges: z.array(displaySurchargeLineDto),
  roomCharges: z.array(displayRoomChargeLineDto),
  itemsAmount: money,
  surchargeAmount: money,
  roomChargeAmount: money,
  totalAmount: money,
  collectedAmount: money,
  remainingAmount: money,
  qr: displayQrDto.nullable(),
  updatedAt: instant,
});

/** Staff-facing display session lifecycle record (returned on close). */
export const displaySessionStateDto = z.strictObject({
  sessionId: displaySessionIdValue,
  token: displayToken,
  orderId: id,
  method: paymentMethodSchema,
  status: displaySessionStatus,
  createdByEmployeeId: id,
  createdAt: instant,
  updatedAt: instant,
  expiresAt: instant,
  closedAt: instant.nullable(),
});

/** Staff-facing display session response including the live guest projection. */
export const displaySessionOutput = displaySessionStateDto.extend({
  projection: displayProjectionDto,
});

export const receiptCopyKind = z.enum(RECEIPT_COPY_KINDS);
export const receiptDeliveryChannel = z.enum(RECEIPT_DELIVERY_CHANNELS);
/** Validated receipt recipient email shared by request and OpenAPI schemas. */
export const receiptEmailValue = z.email().max(MAX_RECEIPT_EMAIL_LENGTH);
export const receiptEmail = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(receiptEmailValue);

export const receiptItemLineDto = displayOrderLineDto.extend({
  quantity: z.number().int().positive(),
});

export const receiptItemGroupDto = z.strictObject({
  orderId: id,
  orderCode: z.string(),
  allocatedAmount: money,
  lines: z.array(receiptItemLineDto),
});

export const receiptSurchargeLineDto = z.strictObject({
  eventSurchargeId: id,
  orderId: id,
  orderCode: z.string(),
  checkInId: id,
  unitPrice: money,
  amount: money,
  allocatedAmount: money,
});

export const receiptRoomChargeLineDto = z.strictObject({
  roomRentalId: id,
  orderId: id,
  orderCode: z.string(),
  roomId: id,
  roomCode: z.string(),
  roomName: z.string(),
  checkedInAt: instant,
  checkedOutAt: instant.nullable(),
  amount: money,
  allocatedAmount: money,
});

export const receiptDiscountLineDto = z.strictObject({
  code: z.string(),
  label: z.string(),
  amount: money,
});

export const receiptPaymentDetailsDto = z.strictObject({
  method: paymentMethodSchema,
  cashTendered: positiveMoney.nullable(),
  change: money.nullable(),
  transferContent: z.string().nullable(),
  bankReference: z.string().nullable(),
});

export const receiptTotalsDto = z.strictObject({
  itemsAmount: money,
  surchargesAmount: money,
  roomChargesAmount: money,
  discountAmount: money,
  transactionAmount: positiveMoney,
});

/** Rendered internal receipt derived from a confirmed collection transaction. */
export const receiptOutput = z.strictObject({
  receiptId: id,
  transactionId: id,
  transactionCode: z.string(),
  issuedAt: instant,
  transactionCreatedAt: instant,
  documentLabel: z.literal(INTERNAL_RECEIPT_LABEL),
  isLegalInvoice: z.literal(false),
  disclaimer: z.literal(INTERNAL_RECEIPT_DISCLAIMER),
  copyKind: receiptCopyKind,
  isCopy: z.boolean(),
  currency: z.literal("VND"),
  payment: receiptPaymentDetailsDto,
  groups: z.strictObject({
    items: z.array(receiptItemGroupDto),
    surcharges: z.array(receiptSurchargeLineDto),
    roomCharges: z.array(receiptRoomChargeLineDto),
    discounts: z.array(receiptDiscountLineDto),
  }),
  totals: receiptTotalsDto,
});

export const receiptSnapshotSchema = receiptOutput.pick({
  transactionCreatedAt: true,
  payment: true,
  groups: true,
  totals: true,
});

const receiptDeliveryCopyKind = {
  copyKind: receiptCopyKind.optional(),
} as const;

export function buildReceiptDeliveryInput<TEmail extends z.ZodType>(
  emailSchema: TEmail,
) {
  return z.discriminatedUnion("channel", [
    z.strictObject({
      channel: z.literal("PRINT"),
      ...receiptDeliveryCopyKind,
    }),
    z.strictObject({
      channel: z.literal("EMAIL"),
      recipient: emailSchema,
      ...receiptDeliveryCopyKind,
    }),
  ]);
}

export const receiptDeliveryInput = buildReceiptDeliveryInput(receiptEmail);

export const receiptDeliveryOutput = z.strictObject({
  receiptId: id,
  transactionId: id,
  channel: receiptDeliveryChannel,
  status: z.enum(["DELIVERED", "READY_TO_PRINT"]),
  recipient: z.string().nullable(),
  deliveredAt: instant,
  retryable: z.literal(false),
  receipt: receiptOutput,
});

export type ItemPaymentSourceDto = z.infer<typeof itemPaymentSourceDto>;
export type EventSurchargePaymentSourceDto = z.infer<
  typeof eventSurchargePaymentSourceDto
>;
export type RoomRentalPaymentSourceDto = z.infer<
  typeof roomRentalPaymentSourceDto
>;
export type PaymentSourcesDto = z.infer<typeof paymentSourcesOutput>;
export type CashCollectionInput = z.infer<typeof cashCollectionInput>;
export type CashAllocationInput = z.infer<typeof cashAllocationInput>;
export type CashCollectionDto = z.infer<typeof cashCollectionOutput>;
export type QrIntentInput = z.infer<typeof qrIntentInput>;
export type QrIntentDto = z.infer<typeof qrIntentOutput>;
export type ReconciliationQuery = z.output<typeof reconciliationQuery>;
export type ReconciliationItemDto = z.infer<typeof reconciliationItemOutput>;
export type ReconciliationListDto = z.infer<typeof reconciliationListOutput>;
export type ReconcilePaymentInput = z.infer<typeof reconcilePaymentInput>;
export type ReconciliationResolutionDto = z.infer<
  typeof reconciliationResolutionOutput
>;
export type BankTransferReturnDto = z.infer<typeof bankTransferReturnOutput>;
export type DisplaySessionStatus = z.infer<typeof displaySessionStatus>;
export type DisplayPaymentStatus = z.infer<typeof displayPaymentStatus>;
export type CreateDisplaySessionInput = z.infer<
  typeof createDisplaySessionInput
>;
export type UpdateDisplaySessionInput = z.infer<
  typeof updateDisplaySessionInput
>;
export type DisplayOrderLineDto = z.infer<typeof displayOrderLineDto>;
export type DisplaySurchargeLineDto = z.infer<typeof displaySurchargeLineDto>;
export type DisplayRoomChargeLineDto = z.infer<typeof displayRoomChargeLineDto>;
export type DisplayQrDto = z.infer<typeof displayQrDto>;
export type DisplayProjectionDto = z.infer<typeof displayProjectionDto>;
export type DisplaySessionStateDto = z.infer<typeof displaySessionStateDto>;
export type DisplaySessionOutputDto = z.infer<typeof displaySessionOutput>;
export type ReceiptCopyKind = z.infer<typeof receiptCopyKind>;
export type ReceiptDeliveryChannel = z.infer<typeof receiptDeliveryChannel>;
export type ReceiptItemLineDto = z.infer<typeof receiptItemLineDto>;
export type ReceiptItemGroupDto = z.infer<typeof receiptItemGroupDto>;
export type ReceiptSurchargeLineDto = z.infer<typeof receiptSurchargeLineDto>;
export type ReceiptRoomChargeLineDto = z.infer<typeof receiptRoomChargeLineDto>;
export type ReceiptDiscountLineDto = z.infer<typeof receiptDiscountLineDto>;
export type ReceiptPaymentDetailsDto = z.infer<typeof receiptPaymentDetailsDto>;
export type ReceiptTotalsDto = z.infer<typeof receiptTotalsDto>;
export type ReceiptDto = z.infer<typeof receiptOutput>;
export type ReceiptDeliveryInput = z.infer<typeof receiptDeliveryInput>;
export type ReceiptDeliveryResultDto = z.infer<typeof receiptDeliveryOutput>;
