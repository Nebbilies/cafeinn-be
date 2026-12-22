import { formatOrderCode } from "../../common/utils/order-code.ts";
import { audit } from "../../common/audit/audit.ts";
import type { PaymentConfig } from "../../config/env.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { lockOpenShiftIfOpen } from "../shifts/shifts.public.ts";
import {
  buildPaymentMismatchAudit,
  type PaymentMismatchReason,
} from "./payments.audit.ts";
import { acquirePaymentLocks } from "./payments.locks.ts";
import {
  buildWebhookAllocations,
  extractPaymentReferenceFromWebhook,
  normalizeWebhookTransferContent,
  parseIncomingSePayWebhook,
  truncateReconciliationNote,
  verifySePayWebhookSignature,
} from "./payment-webhook.ts";
import {
  confirmQrIntentRow,
  createReconciliationTransactionRow,
  findOrderPaymentSources,
  findOrderRoomRentalIds,
  findPendingQrIntentsForOrder,
  findTransactionIdByBankReference,
  recordQrIntentBankEvidence,
  updateReconciliationNote,
  type OrderPaymentSourcesRecord,
  type PendingQrIntentCandidate,
} from "./payments.repository.ts";
import type { PaymentSourcesDto } from "./payments.schema.ts";
import { isUniqueConflict, settleOrdersAndAudit } from "./payments.settlement.ts";
import { summarizePaymentSources } from "./payments.summary.ts";

export type PaymentWebhookRequest = {
  rawBody: Buffer | undefined;
  signatureHeader: string | string[] | undefined;
  timestampHeader: string | string[] | undefined;
  paymentConfig: PaymentConfig;
  nowMs?: number;
};

export type PaymentWebhookOutcome =
  | "confirmed"
  | "ignored"
  | "duplicate"
  | "reconciliation";

type WebhookContext = {
  bankReference: string;
  payloadHash: string;
  amount: number;
  transferContent: string | null;
  orderId: number | null;
  intentId: number | null;
  now: Date;
};

type RecordedQrTransfer = {
  orderId: number;
  intentId: number;
  shiftId: number;
};

type WebhookReceiptResult = PaymentWebhookOutcome | RecordedQrTransfer;

function auditReconciliation(
  tx: Transaction,
  transactionId: number,
  reasonCode: PaymentMismatchReason,
  amount: number,
) {
  return audit(tx, buildPaymentMismatchAudit({ transactionId, reasonCode, amount }));
}

async function recordWebhookReconciliation(
  tx: Transaction,
  context: WebhookContext,
  input: {
    receivedInShiftId: number | null;
    targetOrderId: number | null;
    reasonCode: PaymentMismatchReason;
    note: string;
  },
): Promise<PaymentWebhookOutcome> {
  const row = await createReconciliationTransactionRow(tx, {
    receivedInShiftId: input.receivedInShiftId,
    amount: context.amount,
    bankReference: context.bankReference,
    webhookPayloadHash: context.payloadHash,
    transferContent: context.transferContent,
    targetOrderId: input.targetOrderId,
    reconciliationNote: truncateReconciliationNote(input.note),
  });
  await auditReconciliation(tx, row.id, input.reasonCode, context.amount);
  return "reconciliation";
}

function isMatchingPendingIntent(
  candidate: {
    kind: string;
    method: string;
    status: string;
    targetOrderId: number | null;
    amount: number;
    bankReference: string | null;
    expiresAt: Date | null;
  },
  orderId: number,
  amount: number,
  now: Date,
): boolean {
  return (
    candidate.kind === "COLLECTION" &&
    candidate.method === "BANK_TRANSFER" &&
    candidate.status === "PENDING" &&
    candidate.targetOrderId === orderId &&
    candidate.amount === amount &&
    candidate.bankReference === null &&
    (candidate.expiresAt === null || candidate.expiresAt > now)
  );
}

function pickActivePendingIntent(
  candidates: readonly PendingQrIntentCandidate[],
  amount: number,
  now: Date,
  intentId: number | null,
): PendingQrIntentCandidate | null {
  const scoped =
    intentId === null
      ? candidates
      : candidates.filter((candidate) => candidate.id === intentId);
  const matching = scoped.filter(
    (candidate) =>
      candidate.amount === amount &&
      (candidate.expiresAt === null || candidate.expiresAt > now),
  );
  return matching.length === 1 ? matching[0] : null;
}

function evaluateNoIntentMismatch(
  orderId: number,
  amount: number,
  record: OrderPaymentSourcesRecord,
  candidates: readonly PendingQrIntentCandidate[],
): { reasonCode: PaymentMismatchReason; note: string } {
  const orderCode = formatOrderCode(orderId);
  if (record.order.status === "CANCELLED") {
    return {
      reasonCode: "ORDER_CANCELLED",
      note: `Order ${orderCode} is cancelled.`,
    };
  }
  if (
    record.order.status === "PAID" ||
    summarizePaymentSources(record).dueAmount <= 0
  ) {
    return {
      reasonCode: "ORDER_ALREADY_PAID",
      note: `Order ${orderCode} is already paid.`,
    };
  }
  if (candidates.some((candidate) => candidate.amount === amount)) {
    return {
      reasonCode: "INTENT_EXPIRED",
      note: `Pending QR intent for ${orderCode} (${amount} VND) has expired.`,
    };
  }
  if (candidates.length > 0) {
    const expected = [...new Set(candidates.map((candidate) => candidate.amount))]
      .toSorted((left, right) => left - right)
      .join(", ");
    return {
      reasonCode: "AMOUNT_MISMATCH",
      note: `Transfer amount ${amount} VND does not match pending intent amount(s) ${expected} VND for ${orderCode}.`,
    };
  }
  return {
    reasonCode: "NO_MATCHING_INTENT",
    note: `No pending bank-transfer intent matched ${orderCode} for ${amount} VND.`,
  };
}

function evaluateOrderMismatchForIntent(
  orderId: number,
  amount: number,
  record: OrderPaymentSourcesRecord,
): { reasonCode: PaymentMismatchReason; note: string; summary: PaymentSourcesDto | null } {
  const orderCode = formatOrderCode(orderId);
  if (record.order.status === "CANCELLED") {
    return {
      reasonCode: "ORDER_CANCELLED",
      note: `Order ${orderCode} is cancelled.`,
      summary: null,
    };
  }
  if (record.order.status === "PAID") {
    return {
      reasonCode: "ORDER_ALREADY_PAID",
      note: `Order ${orderCode} is already paid.`,
      summary: null,
    };
  }
  const summary = summarizePaymentSources(record);
  if (summary.dueAmount <= 0) {
    return {
      reasonCode: "ORDER_ALREADY_PAID",
      note: `Order ${orderCode} has no remaining due.`,
      summary: null,
    };
  }
  if (summary.dueAmount < amount) {
    return {
      reasonCode: "AMOUNT_EXCEEDS_DUE",
      note: `Transfer amount ${amount} VND exceeds remaining due ${summary.dueAmount} VND for ${orderCode}.`,
      summary: null,
    };
  }
  return { reasonCode: "NO_MATCHING_INTENT", note: "", summary };
}

async function handleMatchedIntentInTransaction(
  tx: Transaction,
  context: WebhookContext,
  orderId: number,
  openShiftId: number | null,
  candidateId: number,
): Promise<WebhookReceiptResult> {
  const locks = await acquirePaymentLocks(tx, {
    requireShift: false,
    transactionId: candidateId,
    orderIds: [orderId],
  });
  const existingRef = await findTransactionIdByBankReference(
    tx,
    context.bankReference,
  );
  if (existingRef !== null) return "duplicate";

  if (locks.orders.length === 0) {
    return recordWebhookReconciliation(tx, context, {
      receivedInShiftId: openShiftId,
      targetOrderId: null,
      reasonCode: "ORDER_NOT_FOUND",
      note: `Order ${formatOrderCode(orderId)} was not found.`,
    });
  }
  const lockedIntent = locks.transaction;
  if (
    lockedIntent === null ||
    !isMatchingPendingIntent(lockedIntent, orderId, context.amount, context.now)
  ) {
    return recordWebhookReconciliation(tx, context, {
      receivedInShiftId: openShiftId,
      targetOrderId: orderId,
      reasonCode: "NO_MATCHING_INTENT",
      note: `Pending QR intent #${candidateId} for ${formatOrderCode(orderId)} is no longer available.`,
    });
  }
  await recordQrIntentBankEvidence(tx, lockedIntent.id, {
    receivedInShiftId: openShiftId,
    bankReference: context.bankReference,
    webhookPayloadHash: context.payloadHash,
    reconciliationNote: openShiftId === null
      ? "No open cashier shift is available to apply this transfer."
      : "Bank transfer received. Order settlement has not completed.",
  });
  if (openShiftId === null) {
    await auditReconciliation(tx, lockedIntent.id, "SHIFT_NOT_OPEN", context.amount);
    return "reconciliation";
  }
  return { orderId, intentId: lockedIntent.id, shiftId: openShiftId };
}

async function flagRecordedTransfer(
  tx: Transaction,
  intentId: number,
  amount: number,
  reasonCode: PaymentMismatchReason,
  note: string,
): Promise<PaymentWebhookOutcome> {
  await updateReconciliationNote(tx, intentId, truncateReconciliationNote(note));
  await auditReconciliation(tx, intentId, reasonCode, amount);
  return "reconciliation";
}

async function settleRecordedTransfer(
  tx: Transaction,
  context: WebhookContext,
  { orderId, intentId, shiftId }: RecordedQrTransfer,
): Promise<PaymentWebhookOutcome> {
  const roomRentalIds = await findOrderRoomRentalIds(tx, orderId);
  const locks = await acquirePaymentLocks(tx, {
    requireShift: false,
    lockOpenShift: true,
    transactionId: intentId,
    roomRentalIds,
    orderIds: [orderId],
  });
  if (locks.transaction?.status !== "RECONCILIATION_REQUIRED") return "duplicate";
  if (locks.shift?.id !== shiftId) {
    return flagRecordedTransfer(tx, intentId, context.amount, "SHIFT_NOT_OPEN",
      "The receiving shift closed before order settlement completed.");
  }
  const record = await findOrderPaymentSources(tx, orderId);
  if (record === null) {
    return flagRecordedTransfer(tx, intentId, context.amount, "ORDER_NOT_FOUND",
      `Order ${formatOrderCode(orderId)} was not found.`);
  }
  const orderCheck = evaluateOrderMismatchForIntent(orderId, context.amount, record);
  if (orderCheck.summary === null) {
    return flagRecordedTransfer(tx, intentId, context.amount, orderCheck.reasonCode, orderCheck.note);
  }
  const allocations = buildWebhookAllocations(
    orderId,
    context.amount,
    orderCheck.summary,
  );
  const fullyPaid = orderCheck.summary.dueAmount - context.amount === 0;
  await confirmQrIntentRow(tx, { intentId, receivedInShiftId: shiftId, allocations });
  await settleOrdersAndAudit(tx, {
    transactionId: intentId,
    employeeId: null,
    fullyPaidOrderIds: fullyPaid ? [orderId] : [],
  });
  return "confirmed";
}

async function processIncomingWebhookInTransaction(
  tx: Transaction,
  context: WebhookContext,
): Promise<WebhookReceiptResult> {
  const existingRef = await findTransactionIdByBankReference(
    tx,
    context.bankReference,
  );
  if (existingRef !== null) return "duplicate";

  const openShift = await lockOpenShiftIfOpen(tx);
  const openShiftId = openShift?.id ?? null;
  if (context.orderId === null) {
    return recordWebhookReconciliation(tx, context, {
      receivedInShiftId: openShiftId,
      targetOrderId: null,
      reasonCode: "ORDER_CODE_NOT_FOUND",
      note: "No unique CafeInn order code found in webhook transfer memo.",
    });
  }
  const orderId = context.orderId;
  const candidates = await findPendingQrIntentsForOrder(tx, orderId);
  const scopedCandidates =
    context.intentId === null
      ? candidates
      : candidates.filter((candidate) => candidate.id === context.intentId);
  const activeCandidate = pickActivePendingIntent(
    scopedCandidates,
    context.amount,
    context.now,
    context.intentId,
  );
  if (activeCandidate !== null) {
    return handleMatchedIntentInTransaction(
      tx,
      context,
      orderId,
      openShiftId,
      activeCandidate.id,
    );
  }
  await acquirePaymentLocks(tx, { requireShift: false, orderIds: [orderId] });
  const record = await findOrderPaymentSources(tx, orderId);
  if (record === null) {
    return recordWebhookReconciliation(tx, context, {
      receivedInShiftId: openShiftId,
      targetOrderId: null,
      reasonCode: "ORDER_NOT_FOUND",
      note: `Order ${formatOrderCode(orderId)} was not found.`,
    });
  }
  const mismatch = evaluateNoIntentMismatch(
    orderId,
    context.amount,
    record,
    scopedCandidates,
  );
  return recordWebhookReconciliation(tx, context, {
    receivedInShiftId: openShiftId,
    targetOrderId: orderId,
    reasonCode: mismatch.reasonCode,
    note: mismatch.note,
  });
}

async function resolveDuplicateOrRethrow(
  bankReference: string,
  error: unknown,
): Promise<PaymentWebhookOutcome> {
  if (!isUniqueConflict(error)) throw error;
  const existing = await transaction((tx) =>
    findTransactionIdByBankReference(tx, bankReference),
  );
  if (existing !== null) return "duplicate";
  throw error;
}

function flagFailedSettlement(
  context: WebhookContext,
  { intentId, orderId }: RecordedQrTransfer,
): Promise<PaymentWebhookOutcome> {
  return transaction(async (tx) => {
    const { transaction: payment } = await acquirePaymentLocks(tx, {
      requireShift: false,
      transactionId: intentId,
    });
    if (payment?.status !== "RECONCILIATION_REQUIRED") return "duplicate";
    return flagRecordedTransfer(tx, intentId, context.amount, "POST_CONFIRMATION_UPDATE_FAILED",
      `Order settlement update failed for ${formatOrderCode(orderId)}.`);
  });
}

/**
 * Authenticate, deduplicate, and apply one SePay-compatible incoming bank
 * transfer webhook. Authentication errors throw `401 WEBHOOK_AUTH_FAILED`
 * before any database access. Outgoing transfers are acknowledged as ignored
 * before incoming-only fields are validated; authenticated duplicates and
 * mismatches settle without throwing so the provider stops retrying.
 */
export async function ingestPaymentWebhook(
  input: PaymentWebhookRequest,
): Promise<{ outcome: PaymentWebhookOutcome }> {
  const verified = verifySePayWebhookSignature({
    rawBody: input.rawBody,
    signatureHeader: input.signatureHeader,
    timestampHeader: input.timestampHeader,
    secret: input.paymentConfig.webhookSecret,
    maxDriftSeconds: input.paymentConfig.webhookMaxDriftSeconds,
    nowMs: input.nowMs,
  });
  const payload = parseIncomingSePayWebhook(input.rawBody as Buffer);
  if (payload === null) return { outcome: "ignored" };
  const reference = extractPaymentReferenceFromWebhook(payload);
  const context: WebhookContext = {
    bankReference: payload.referenceCode,
    payloadHash: verified.payloadHash,
    amount: payload.transferAmount,
    transferContent: normalizeWebhookTransferContent(payload),
    orderId: reference.orderId,
    intentId: reference.intentId,
    now: new Date(input.nowMs ?? Date.now()),
  };
  // Commit the bank evidence under the order lock before attempting settlement.
  // Even if settlement rolls back, the cashier sees an unresolved collection.
  const receipt = await transaction((tx) =>
    processIncomingWebhookInTransaction(tx, context),
  ).catch((error: unknown) => resolveDuplicateOrRethrow(context.bankReference, error));
  if (typeof receipt === "string") return { outcome: receipt };
  const outcome = await transaction((tx) =>
    settleRecordedTransfer(tx, context, receipt),
  ).catch(() => flagFailedSettlement(context, receipt));
  return { outcome };
}
