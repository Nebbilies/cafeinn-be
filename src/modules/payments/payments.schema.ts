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
  MAX_BANK_REFERENCE_LENGTH,
  MAX_RECONCILIATION_NOTE_LENGTH,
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
});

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
