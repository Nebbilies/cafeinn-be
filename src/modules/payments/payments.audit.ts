import { MAX_UNSIGNED_SMALLINT } from "../../common/constants/database-limits.constants.ts";
import { PAYMENT_TRANSACTION_ENTITY_TYPE } from "./payments.constants.ts";

export type PaidItemEvidence = {
  orderItemId: number;
  quantity: number;
};

export type PaymentConfirmedAuditDetails = {
  fullyPaidOrderIds: number[];
  paidItems: PaidItemEvidence[];
};

export type PaymentConfirmedAuditInput = {
  transactionId: number;
  employeeId: number | null;
  fullyPaidOrderIds: readonly number[];
  paidItems: readonly PaidItemEvidence[];
};

export type PaymentMismatchReason =
  | "ORDER_CODE_NOT_FOUND"
  | "ORDER_NOT_FOUND"
  | "NO_MATCHING_INTENT"
  | "AMBIGUOUS_INTENT"
  | "AMOUNT_MISMATCH"
  | "INTENT_EXPIRED"
  | "ORDER_CANCELLED"
  | "ORDER_ALREADY_PAID"
  | "AMOUNT_EXCEEDS_DUE"
  | "SHIFT_NOT_OPEN"
  | "POST_CONFIRMATION_UPDATE_FAILED";

export type PaymentMismatchAuditInput = {
  transactionId: number;
  reasonCode: PaymentMismatchReason;
  amount: number;
};

function assertPositiveInt(value: number, label: string): void {
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${label} must be a positive integer.`);
  }
}

/**
 * Build the `PAYMENT_CONFIRMED` audit entry consumed by `collection-refunds`
 * (`entityType: "PaymentTransaction"`, `entityKey: { id }`,
 * `details: { fullyPaidOrderIds, paidItems }`).
 */
export function buildPaymentConfirmedAudit(input: PaymentConfirmedAuditInput) {
  assertPositiveInt(input.transactionId, "transactionId");
  const fullyPaidOrderIds = [...new Set(input.fullyPaidOrderIds)].toSorted(
    (left, right) => left - right,
  );
  for (const orderId of fullyPaidOrderIds) {
    assertPositiveInt(orderId, "fullyPaidOrderIds entry");
  }
  const seenItemIds = new Set<number>();
  const paidItems: PaidItemEvidence[] = [];
  for (const item of input.paidItems) {
    assertPositiveInt(item.orderItemId, "paidItems.orderItemId");
    if (seenItemIds.has(item.orderItemId)) {
      throw new Error("paidItems must contain unique orderItemId values.");
    }
    if (
      !Number.isInteger(item.quantity) ||
      item.quantity < 1 ||
      item.quantity > MAX_UNSIGNED_SMALLINT
    ) {
      throw new Error("paidItems.quantity must be a positive 16-bit integer.");
    }
    seenItemIds.add(item.orderItemId);
    paidItems.push({ orderItemId: item.orderItemId, quantity: item.quantity });
  }
  paidItems.sort((left, right) => left.orderItemId - right.orderItemId);

  return {
    action: "PAYMENT_CONFIRMED" as const,
    entityType: PAYMENT_TRANSACTION_ENTITY_TYPE,
    entityKey: { id: input.transactionId },
    employeeId: input.employeeId,
    details: {
      fullyPaidOrderIds,
      paidItems,
    } satisfies PaymentConfirmedAuditDetails,
  };
}

/**
 * Build the `PAYMENT_MISMATCH` audit entry matching `auditFailureDetails`
 * (`entityType: "PaymentTransaction"`, `entityKey: { id }`,
 * `details: { reasonCode, transactionId, amount }`).
 */
export function buildPaymentMismatchAudit(input: PaymentMismatchAuditInput) {
  assertPositiveInt(input.transactionId, "transactionId");
  assertPositiveInt(input.amount, "amount");
  return {
    action: "PAYMENT_MISMATCH" as const,
    entityType: PAYMENT_TRANSACTION_ENTITY_TYPE,
    entityKey: { id: input.transactionId },
    employeeId: null,
    details: {
      reasonCode: input.reasonCode,
      transactionId: input.transactionId,
      amount: input.amount,
    },
  };
}
