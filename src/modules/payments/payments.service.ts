import { createHash } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { pageResult } from "../../common/pagination.ts";
import { formatOrderCode } from "../../common/utils/order-code.ts";
import {
  vietQrAccountNumberSchema,
  vietQrBankBinSchema,
  type PaymentConfig,
} from "../../config/env.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import { authorize, authorizeAnyOf } from "../auth/auth.service.ts";
import { lockOrderRows } from "../orders/orders.public.ts";
import { lockOpenShiftIfOpen } from "../shifts/shifts.public.ts";
import {
  PAYMENTS_MANAGE_PERMISSION,
  PAYMENTS_RECONCILIATION_READ_PERMISSIONS,
  PAYMENTS_RECONCILE_PERMISSION,
} from "./payments.constants.ts";
import {
  buildPaymentConfirmedAudit,
  buildPaymentMismatchAudit,
  type PaymentMismatchReason,
} from "./payments.audit.ts";
import { acquirePaymentLocks } from "./payments.locks.ts";
import {
  buildWebhookAllocations,
  extractOrderIdFromWebhook,
  normalizeWebhookTransferContent,
  parseSePayWebhookPayload,
  truncateReconciliationNote,
  verifySePayWebhookSignature,
} from "./payment-webhook.ts";
import {
  confirmQrIntentRow,
  countTransactionAllocations,
  createCashCollectionRow,
  createQrIntentRow,
  createReconciliationTransactionRow,
  findCashCollectionByRequestKey,
  findEventSurchargeOrderIds,
  findOrderPaymentSources,
  findOrderSettledItems,
  findPendingQrIntentsForOrder,
  findQrIntentByRequestKey,
  findReconciliationPage,
  findRoomRentalChargeOrderIds,
  findSettledItemsForOrders,
  findTransactionIdByBankReference,
  markOrderPaid,
  markOrdersPaid,
  resolveReconciliationTransactionRow,
  type CashCollectionRow,
  type OrderPaymentSourcesRecord,
  type PendingQrIntentCandidate,
  type QrIntentRow,
  type ReconciliationItemRow,
  type ReconciliationResolutionRow,
} from "./payments.repository.ts";
import {
  paymentAllocationSourceKey,
  type CashAllocationInput,
  type CashCollectionDto,
  type CashCollectionInput,
  type PaymentSourcesDto,
  type QrIntentDto,
  type QrIntentInput,
  type ReconcilePaymentInput,
  type ReconciliationItemDto,
  type ReconciliationListDto,
  type ReconciliationQuery,
  type ReconciliationResolutionDto,
} from "./payments.schema.ts";
import { summarizePaymentSources } from "./payments.summary.ts";
import { buildVietQrPayload } from "./vietqr.ts";

const CASH_COLLECTION_SCOPE = "CASH_COLLECTION";
const QR_INTENT_SCOPE = "QR_INTENT";

type CanonicalAllocation = {
  orderId: number | null;
  eventSurchargeId: number | null;
  roomRentalId: number | null;
  amount: number;
};

type PaymentRequestKey = {
  requestKey: string;
  fingerprint: string;
};

type ResolvedVietQrConfig = {
  bankBin: string;
  accountNumber: string;
};

export type QrPaymentIntentResult = {
  intent: QrIntentDto;
  replayed: boolean;
};

/**
 * Read one order's per-source payable breakdown from a single RepeatableRead
 * snapshot so source totals and confirmed allocations never disagree.
 */
export function readOrderPaymentSources(
  token: string,
  orderId: number,
): Promise<PaymentSourcesDto> {
  return transaction(async (tx) => {
    await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
    const record = await findOrderPaymentSources(tx, orderId);
    if (record === null) throw new ApiError(404, "ORDER_NOT_FOUND");
    return summarizePaymentSources(record);
  }, "RepeatableRead");
}

/** Reject cash tendered below the amount being collected with a stable code. */
export function assertCashTenderSufficient(input: {
  amount: number;
  cashTendered: number;
}): void {
  if (input.cashTendered < input.amount) {
    throw new ApiError(
      400,
      "CASH_INSUFFICIENT",
      "Cash tendered must be at least the collection amount.",
    );
  }
}

function normalizeAllocation(allocation: CashAllocationInput): CanonicalAllocation {
  return {
    orderId: allocation.orderId ?? null,
    eventSurchargeId: allocation.eventSurchargeId ?? null,
    roomRentalId: allocation.roomRentalId ?? null,
    amount: allocation.amount,
  };
}

function sourceRank(allocation: CanonicalAllocation): number {
  if (allocation.orderId !== null) return 0;
  if (allocation.eventSurchargeId !== null) return 1;
  return 2;
}

function sourceId(allocation: CanonicalAllocation): number {
  if (allocation.orderId !== null) return allocation.orderId;
  if (allocation.eventSurchargeId !== null) return allocation.eventSurchargeId;
  return allocation.roomRentalId ?? 0;
}

function compareCanonicalAllocations(
  left: CanonicalAllocation,
  right: CanonicalAllocation,
): number {
  const rankDifference = sourceRank(left) - sourceRank(right);
  if (rankDifference !== 0) return rankDifference;
  const idDifference = sourceId(left) - sourceId(right);
  if (idDifference !== 0) return idDifference;
  return left.amount - right.amount;
}

/**
 * Stable SHA-256 of the canonical cash collection payload. The request key is
 * excluded so replays hash identically, while the order and operation scope are
 * included so the same key cannot be reused for another order or payment flow.
 */
export function cashCollectionFingerprint(
  orderId: number,
  input: {
    amount: number;
    cashTendered: number;
    allocations: readonly CashAllocationInput[];
    requestKey?: string;
  },
): string {
  const allocations = input.allocations
    .map(normalizeAllocation)
    .toSorted(compareCanonicalAllocations);
  return createHash("sha256")
    .update(
      JSON.stringify({
        operation: CASH_COLLECTION_SCOPE,
        orderId,
        amount: input.amount,
        cashTendered: input.cashTendered,
        allocations,
      }),
    )
    .digest("hex");
}

/**
 * Stable SHA-256 of the canonical QR payment intent payload. The request key is
 * excluded so replays hash identically; an explicit amount is distinguished
 * from the omitted default so the same key cannot change its request shape.
 */
export function qrIntentFingerprint(
  orderId: number,
  input: { amount?: number; requestKey?: string },
): string {
  return createHash("sha256")
    .update(
      JSON.stringify({
        operation: QR_INTENT_SCOPE,
        orderId,
        amount: input.amount ?? null,
      }),
    )
    .digest("hex");
}

function allocationSourceKey(allocation: CashAllocationInput, orderId: number): string {
  if (allocation.orderId !== undefined && allocation.orderId !== orderId) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      "A direct order allocation must target the requested order.",
    );
  }
  return paymentAllocationSourceKey(allocation);
}

function buildDueBySource(
  orderId: number,
  summary: PaymentSourcesDto,
): Map<string, number> {
  const dueBySource = new Map<string, number>([
    [`order:${orderId}`, summary.sources.items.dueAmount],
  ]);
  for (const surcharge of summary.sources.eventSurcharges) {
    dueBySource.set(`surcharge:${surcharge.eventSurchargeId}`, surcharge.dueAmount);
  }
  for (const rental of summary.sources.roomRentals) {
    dueBySource.set(`rental:${rental.roomRentalId}`, rental.dueAmount);
  }
  return dueBySource;
}

function validateAllocations(
  orderId: number,
  amount: number,
  allocations: readonly CashAllocationInput[],
  summary: PaymentSourcesDto,
): void {
  const dueBySource = buildDueBySource(orderId, summary);
  const requestedBySource = new Map<string, number>();
  let requestedTotal = 0;
  for (const allocation of allocations) {
    const key = allocationSourceKey(allocation, orderId);
    if (!dueBySource.has(key)) {
      throw new ApiError(
        400,
        "INVALID_INPUT",
        "An allocation source does not belong to the requested order.",
      );
    }
    requestedTotal += allocation.amount;
    requestedBySource.set(
      key,
      (requestedBySource.get(key) ?? 0) + allocation.amount,
    );
  }
  if (requestedTotal !== amount) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      "Allocations must sum to the collection amount.",
    );
  }
  for (const [key, requested] of requestedBySource) {
    const due = dueBySource.get(key) ?? 0;
    if (requested > due) {
      throw new ApiError(
        409,
        "PAYMENT_EXCEEDS_DUE",
        "An allocation exceeds the remaining due for its source.",
      );
    }
  }
}

function settledPaidItems(
  items: { id: number; quantity: number; cancelledQuantity: number }[],
) {
  return items
    .filter((item) => item.quantity - item.cancelledQuantity > 0)
    .map((item) => ({
      orderItemId: item.id,
      quantity: item.quantity - item.cancelledQuantity,
    }));
}

function isSucceededCashCollection(row: CashCollectionRow): boolean {
  return (
    row.kind === "COLLECTION" &&
    row.method === "CASH" &&
    row.status === "SUCCEEDED"
  );
}

function cashChange(row: CashCollectionRow): number {
  if (row.cashTendered === null) {
    throw new Error(`Cash collection transaction ${row.id} is missing cashTendered.`);
  }
  return row.cashTendered - row.amount;
}

function presentCashCollection(
  row: CashCollectionRow,
  order: PaymentSourcesDto,
  replayed: boolean,
): CashCollectionDto {
  if (
    row.receivedInShiftId === null ||
    row.targetOrderId === null ||
    row.requestKey === null ||
    row.cashTendered === null
  ) {
    throw new Error(`Cash collection transaction ${row.id} is incomplete.`);
  }
  if (!isSucceededCashCollection(row)) {
    throw new Error(`Payment transaction ${row.id} is not a succeeded cash collection.`);
  }
  const change = cashChange(row);
  const transactionDto = {
    id: row.id,
    kind: "COLLECTION" as const,
    method: "CASH" as const,
    status: "SUCCEEDED" as const,
    amount: row.amount,
    cashTendered: row.cashTendered,
    change,
    receivedInShiftId: row.receivedInShiftId,
    targetOrderId: row.targetOrderId,
    requestKey: row.requestKey,
    createdAt: row.createdAt.toISOString(),
    allocations: row.paymentAllocations,
  };
  return {
    transactionId: row.id,
    transaction: transactionDto,
    change,
    order,
    replayed,
  };
}

function paymentRequestConflict(isSameOperation: boolean): ApiError {
  if (isSameOperation) {
    return new ApiError(
      409,
      "PAYMENT_REQUEST_CONFLICT",
      "The request key was already used with a different payload.",
    );
  }
  return new ApiError(
    409,
    "PAYMENT_REQUEST_CONFLICT",
    "The request key already belongs to a different payment request.",
  );
}

function conflictReplay(row: CashCollectionRow): ApiError {
  return paymentRequestConflict(isSucceededCashCollection(row));
}

async function loadCashReplay(
  tx: Transaction,
  orderId: number,
  key: PaymentRequestKey,
): Promise<CashCollectionDto | null> {
  const existing = await findCashCollectionByRequestKey(tx, key.requestKey);
  if (existing === null) return null;
  if (
    existing.requestFingerprint !== key.fingerprint ||
    !isSucceededCashCollection(existing)
  ) {
    throw conflictReplay(existing);
  }
  const record = await findOrderPaymentSources(tx, orderId);
  if (record === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  return presentCashCollection(existing, summarizePaymentSources(record), true);
}

function validateOrderPayable(
  record: OrderPaymentSourcesRecord,
  orderId: number,
): PaymentSourcesDto {
  if (record.order.status === "CANCELLED") {
    throw new ApiError(409, "ORDER_CANCELLED");
  }
  if (record.order.status === "PAID") {
    throw new ApiError(409, "ORDER_ALREADY_PAID");
  }
  const summary = summarizePaymentSources(record);
  if (summary.dueAmount <= 0) {
    throw new ApiError(409, "ORDER_ALREADY_PAID");
  }
  if (record.order.id !== orderId) {
    throw new ApiError(404, "ORDER_NOT_FOUND");
  }
  return summary;
}

async function lockOrderForPayment(
  tx: Transaction,
  orderId: number,
): Promise<number> {
  const locks = await acquirePaymentLocks(tx, {
    requireShift: true,
    orderIds: [orderId],
  });
  if (locks.shift === null) throw new ApiError(409, "SHIFT_NOT_OPEN");
  return locks.shift.id;
}

async function loadPayableOrder(
  tx: Transaction,
  orderId: number,
): Promise<PaymentSourcesDto> {
  const record = await findOrderPaymentSources(tx, orderId);
  if (record === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  return validateOrderPayable(record, orderId);
}

async function recordCashCollection(
  tx: Transaction,
  employeeId: number,
  orderId: number,
  shiftId: number,
  input: CashCollectionInput,
  fingerprint: string,
  summary: PaymentSourcesDto,
) {
  const fullyPaid = summary.dueAmount - input.amount === 0;
  const row = await createCashCollectionRow(tx, {
    receivedInShiftId: shiftId,
    amount: input.amount,
    cashTendered: input.cashTendered,
    requestKey: input.requestKey,
    requestFingerprint: fingerprint,
    targetOrderId: orderId,
    allocations: input.allocations.map((allocation) => ({
      amount: allocation.amount,
      orderId: allocation.orderId ?? null,
      eventSurchargeId: allocation.eventSurchargeId ?? null,
      roomRentalId: allocation.roomRentalId ?? null,
    })),
  });
  let paidItems: { orderItemId: number; quantity: number }[] = [];
  if (fullyPaid) {
    await markOrderPaid(tx, orderId);
    paidItems = settledPaidItems(await findOrderSettledItems(tx, orderId));
  }
  await audit(tx, buildPaymentConfirmedAudit({
    transactionId: row.id,
    employeeId,
    fullyPaidOrderIds: fullyPaid ? [orderId] : [],
    paidItems,
  }));
  return row;
}

async function collectCashInTransaction(
  tx: Transaction,
  token: string,
  orderId: number,
  input: CashCollectionInput,
  key: PaymentRequestKey,
): Promise<CashCollectionDto> {
  const actor = await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
  assertCashTenderSufficient(input);
  const earlyReplay = await loadCashReplay(tx, orderId, key);
  if (earlyReplay !== null) return earlyReplay;

  const shiftId = await lockOrderForPayment(tx, orderId);
  const lockedReplay = await loadCashReplay(tx, orderId, key);
  if (lockedReplay !== null) return lockedReplay;
  const summary = await loadPayableOrder(tx, orderId);
  validateAllocations(orderId, input.amount, input.allocations, summary);

  const row = await recordCashCollection(
    tx,
    actor.id,
    orderId,
    shiftId,
    input,
    key.fingerprint,
    summary,
  );
  const updated = await findOrderPaymentSources(tx, orderId);
  if (updated === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  return presentCashCollection(row, summarizePaymentSources(updated), false);
}

function isUniqueConflict(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

function isShiftNotOpen(error: unknown): boolean {
  return (
    error instanceof ApiError &&
    error.status === 409 &&
    error.code === "SHIFT_NOT_OPEN"
  );
}

function loadReplayAfterConflict<T>(
  token: string,
  load: (tx: Transaction) => Promise<T | null>,
): Promise<T | null> {
  return transaction(async (tx) => {
    await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
    return load(tx);
  });
}

async function runWithReplay<T>(
  create: () => Promise<T>,
  loadReplay: () => Promise<T | null>,
): Promise<T> {
  try {
    return await create();
  } catch (error) {
    if (!isUniqueConflict(error) && !isShiftNotOpen(error)) throw error;
    const replay = await loadReplay();
    if (replay !== null) return replay;
    throw error;
  }
}

function requireVietQrConfig(config: PaymentConfig): ResolvedVietQrConfig {
  const bankBin = vietQrBankBinSchema.safeParse(config.vietQrBankBin);
  const accountNumber = vietQrAccountNumberSchema.safeParse(
    config.vietQrAccountNumber,
  );
  if (!bankBin.success || !accountNumber.success) {
    throw new ApiError(
      503,
      "PAYMENT_QR_UNAVAILABLE",
      "VietQR payment configuration is unavailable.",
    );
  }
  return { bankBin: bankBin.data, accountNumber: accountNumber.data };
}

function isQrIntentTransaction(row: QrIntentRow): boolean {
  return row.kind === "COLLECTION" && row.method === "BANK_TRANSFER";
}

function presentQrIntent(
  row: QrIntentRow,
  orderId: number,
  config: ResolvedVietQrConfig,
): QrIntentDto {
  if (
    row.targetOrderId === null ||
    row.requestKey === null ||
    row.transferContent === null ||
    row.expiresAt === null
  ) {
    throw new Error(`QR payment intent transaction ${row.id} is incomplete.`);
  }
  if (!isQrIntentTransaction(row) || row.targetOrderId !== orderId) {
    throw new Error(`Payment transaction ${row.id} is not a QR intent.`);
  }
  return {
    transactionId: row.id,
    orderId,
    orderCode: formatOrderCode(orderId),
    amount: row.amount,
    status: row.status,
    transferContent: row.transferContent,
    qrPayload: buildVietQrPayload({
      bankBin: config.bankBin,
      accountNumber: config.accountNumber,
      amount: row.amount,
      transferContent: row.transferContent,
    }),
    expiresAt: row.expiresAt.toISOString(),
  };
}

async function loadQrReplay(
  tx: Transaction,
  orderId: number,
  key: PaymentRequestKey,
  config: ResolvedVietQrConfig,
): Promise<QrIntentDto | null> {
  const existing = await findQrIntentByRequestKey(tx, key.requestKey);
  if (existing === null) return null;
  if (existing.requestFingerprint !== key.fingerprint) {
    throw paymentRequestConflict(isQrIntentTransaction(existing));
  }
  if (!isQrIntentTransaction(existing) || existing.targetOrderId !== orderId) {
    throw paymentRequestConflict(false);
  }
  return presentQrIntent(existing, orderId, config);
}

async function createQrIntentInTransaction(
  tx: Transaction,
  token: string,
  orderId: number,
  input: QrIntentInput,
  key: PaymentRequestKey,
  paymentConfig: PaymentConfig,
): Promise<QrPaymentIntentResult> {
  await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
  const config = requireVietQrConfig(paymentConfig);
  const earlyReplay = await loadQrReplay(tx, orderId, key, config);
  if (earlyReplay !== null) return { intent: earlyReplay, replayed: true };

  const shiftId = await lockOrderForPayment(tx, orderId);
  const lockedReplay = await loadQrReplay(tx, orderId, key, config);
  if (lockedReplay !== null) return { intent: lockedReplay, replayed: true };
  const summary = await loadPayableOrder(tx, orderId);
  const amount = input.amount ?? summary.dueAmount;
  if (amount > summary.dueAmount) {
    throw new ApiError(409, "PAYMENT_EXCEEDS_DUE");
  }

  const row = await createQrIntentRow(tx, {
    receivedInShiftId: shiftId,
    amount,
    requestKey: key.requestKey,
    requestFingerprint: key.fingerprint,
    targetOrderId: orderId,
    transferContent: formatOrderCode(orderId),
    expiresAt: new Date(Date.now() + paymentConfig.qrTtlSeconds * 1000),
  });
  return { intent: presentQrIntent(row, orderId, config), replayed: false };
}

function loadQrReplayAfterConflict(
  token: string,
  orderId: number,
  key: PaymentRequestKey,
  paymentConfig: PaymentConfig,
): Promise<QrPaymentIntentResult | null> {
  return loadReplayAfterConflict(token, async (tx) => {
    const config = requireVietQrConfig(paymentConfig);
    const intent = await loadQrReplay(tx, orderId, key, config);
    return intent === null ? null : { intent, replayed: true };
  });
}

/**
 * Create a pending bank-transfer QR intent for an order's remaining due or an
 * explicit positive amount. Repeating the same request key and payload replays
 * the committed intent; a different payload under the same key is rejected with
 * `409 PAYMENT_REQUEST_CONFLICT`. Never marks the order paid or writes
 * allocations.
 */
export function createQrPaymentIntent(
  token: string,
  orderId: number,
  input: QrIntentInput,
  paymentConfig: PaymentConfig,
): Promise<QrPaymentIntentResult> {
  const key: PaymentRequestKey = {
    requestKey: input.requestKey,
    fingerprint: qrIntentFingerprint(orderId, input),
  };
  return runWithReplay(
    () =>
      transaction((tx) =>
        createQrIntentInTransaction(
          tx,
          token,
          orderId,
          input,
          key,
          paymentConfig,
        ),
      ),
    () => loadQrReplayAfterConflict(token, orderId, key, paymentConfig),
  );
}

/**
 * Collect cash against an order's payable sources in one transaction. Repeating
 * the same request key replays the committed result; a different payload under
 * the same key is rejected with `409 PAYMENT_REQUEST_CONFLICT`.
 */
export function collectCash(
  token: string,
  orderId: number,
  input: CashCollectionInput,
): Promise<CashCollectionDto> {
  assertCashTenderSufficient(input);
  const key: PaymentRequestKey = {
    requestKey: input.requestKey,
    fingerprint: cashCollectionFingerprint(orderId, input),
  };
  return runWithReplay(
    () =>
      transaction((tx) =>
        collectCashInTransaction(tx, token, orderId, input, key),
      ),
    () =>
      loadReplayAfterConflict(token, (tx) =>
        loadCashReplay(tx, orderId, key),
      ),
  );
}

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
  now: Date;
};

class PostConfirmationUpdateError extends Error {
  readonly orderId: number;
  readonly intentId: number;

  constructor(orderId: number, intentId: number, cause: unknown) {
    super(`Post-confirmation order update failed for intent ${intentId}.`, {
      cause,
    });
    this.orderId = orderId;
    this.intentId = intentId;
  }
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
  await audit(
    tx,
    buildPaymentMismatchAudit({
      transactionId: row.id,
      reasonCode: input.reasonCode,
      amount: context.amount,
    }),
  );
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
): PendingQrIntentCandidate | null {
  return (
    candidates.find(
      (candidate) =>
        candidate.amount === amount &&
        (candidate.expiresAt === null || candidate.expiresAt > now),
    ) ?? null
  );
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
): Promise<PaymentWebhookOutcome> {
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

  const record = await findOrderPaymentSources(tx, orderId);
  if (record === null) {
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
  const orderCheck = evaluateOrderMismatchForIntent(
    orderId,
    context.amount,
    record,
  );
  if (orderCheck.summary === null) {
    return recordWebhookReconciliation(tx, context, {
      receivedInShiftId: openShiftId,
      targetOrderId: orderId,
      reasonCode: orderCheck.reasonCode,
      note: orderCheck.note,
    });
  }
  const receivedInShiftId = openShiftId ?? lockedIntent.receivedInShiftId;
  if (receivedInShiftId === null) {
    return recordWebhookReconciliation(tx, context, {
      receivedInShiftId: null,
      targetOrderId: orderId,
      reasonCode: "POST_CONFIRMATION_UPDATE_FAILED",
      note: `Pending QR intent #${lockedIntent.id} has no receiving shift recorded.`,
    });
  }
  const allocations = buildWebhookAllocations(
    orderId,
    context.amount,
    orderCheck.summary,
  );
  const fullyPaid = orderCheck.summary.dueAmount - context.amount === 0;
  try {
    await confirmQrIntentRow(tx, {
      intentId: lockedIntent.id,
      receivedInShiftId,
      bankReference: context.bankReference,
      webhookPayloadHash: context.payloadHash,
      allocations,
    });
    let paidItems: { orderItemId: number; quantity: number }[] = [];
    if (fullyPaid) {
      await markOrderPaid(tx, orderId);
      paidItems = settledPaidItems(await findOrderSettledItems(tx, orderId));
    }
    await audit(
      tx,
      buildPaymentConfirmedAudit({
        transactionId: lockedIntent.id,
        employeeId: null,
        fullyPaidOrderIds: fullyPaid ? [orderId] : [],
        paidItems,
      }),
    );
  } catch (error) {
    if (isUniqueConflict(error)) throw error;
    throw new PostConfirmationUpdateError(orderId, lockedIntent.id, error);
  }
  return "confirmed";
}

async function processIncomingWebhookInTransaction(
  tx: Transaction,
  context: WebhookContext,
): Promise<PaymentWebhookOutcome> {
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
  const activeCandidate = pickActivePendingIntent(
    candidates,
    context.amount,
    context.now,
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
    candidates,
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

async function recordPostConfirmationFailure(
  context: WebhookContext,
  error: PostConfirmationUpdateError,
): Promise<PaymentWebhookOutcome> {
  try {
    return await transaction(async (tx) => {
      const existing = await findTransactionIdByBankReference(
        tx,
        context.bankReference,
      );
      if (existing !== null) return "duplicate";
      const openShift = await lockOpenShiftIfOpen(tx);
      return recordWebhookReconciliation(tx, context, {
        receivedInShiftId: openShift?.id ?? null,
        targetOrderId: error.orderId,
        reasonCode: "POST_CONFIRMATION_UPDATE_FAILED",
        note: `Order settlement update failed after matching intent #${error.intentId} for ${formatOrderCode(error.orderId)}.`,
      });
    });
  } catch (reconciliationError) {
    return resolveDuplicateOrRethrow(
      context.bankReference,
      reconciliationError,
    );
  }
}

/**
 * Authenticate, deduplicate, and apply one SePay-compatible incoming bank
 * transfer webhook. Authentication errors throw `401 WEBHOOK_AUTH_FAILED`
 * before any database access; authenticated duplicates and mismatches settle
 * without throwing so the provider stops retrying.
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
  const payload = parseSePayWebhookPayload(input.rawBody as Buffer);
  if (payload.transferType !== "in") {
    return { outcome: "ignored" };
  }
  const context: WebhookContext = {
    bankReference: payload.referenceCode,
    payloadHash: verified.payloadHash,
    amount: payload.transferAmount,
    transferContent: normalizeWebhookTransferContent(payload),
    orderId: extractOrderIdFromWebhook(payload),
    now: new Date(input.nowMs ?? Date.now()),
  };
  try {
    const outcome = await transaction((tx) =>
      processIncomingWebhookInTransaction(tx, context),
    );
    return { outcome };
  } catch (error) {
    if (error instanceof PostConfirmationUpdateError) {
      return {
        outcome: await recordPostConfirmationFailure(context, error),
      };
    }
    return {
      outcome: await resolveDuplicateOrRethrow(context.bankReference, error),
    };
  }
}

function presentReconciliationItem(
  row: ReconciliationItemRow,
): ReconciliationItemDto {
  return {
    transactionId: row.id,
    method: row.method,
    amount: row.amount,
    bankReference: row.bankReference,
    transferContent: row.transferContent,
    receivedInShiftId: row.receivedInShiftId,
    reconciliationNote: row.reconciliationNote,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Read one page of `RECONCILIATION_REQUIRED` cases and its filtered total from
 * a single `RepeatableRead` snapshot. Reading requires `refunds.approve` or
 * `reports.read`.
 */
export async function listReconciliationTransactions(
  token: string,
  query: ReconciliationQuery,
): Promise<ReconciliationListDto> {
  await transaction((tx) =>
    authorizeAnyOf(tx, token, PAYMENTS_RECONCILIATION_READ_PERMISSIONS),
  );
  const { rows, count } = await transaction(
    (tx) => findReconciliationPage(tx, query),
    "RepeatableRead",
  );
  return pageResult(rows.map(presentReconciliationItem), query, count);
}

function resolveReconciliationShiftId(
  openShiftId: number | null,
  existingShiftId: number | null,
): number {
  if (existingShiftId !== null) return existingShiftId;
  if (openShiftId === null) {
    throw new ApiError(409, "SHIFT_NOT_OPEN");
  }
  return openShiftId;
}

async function resolveAllocationOwners(
  tx: Transaction,
  allocations: readonly CashAllocationInput[],
): Promise<Map<string, number>> {
  const surchargeIds = [
    ...new Set(
      allocations.flatMap((allocation) =>
        allocation.eventSurchargeId === undefined
          ? []
          : [allocation.eventSurchargeId],
      ),
    ),
  ];
  const rentalIds = [
    ...new Set(
      allocations.flatMap((allocation) =>
        allocation.roomRentalId === undefined ? [] : [allocation.roomRentalId],
      ),
    ),
  ];
  const surchargeRows = await findEventSurchargeOrderIds(tx, surchargeIds);
  const rentalRows = await findRoomRentalChargeOrderIds(tx, rentalIds);
  const surchargeOwners = new Map(
    surchargeRows.map((row) => [row.id, row.orderId] as const),
  );
  const rentalOwners = new Map(
    rentalRows.map((row) => [row.id, row.roomChargeOrderId] as const),
  );
  const owners = new Map<string, number>();
  for (const allocation of allocations) {
    const key = paymentAllocationSourceKey(allocation);
    if (allocation.orderId !== undefined) {
      owners.set(key, allocation.orderId);
      continue;
    }
    if (allocation.eventSurchargeId !== undefined) {
      const ownerId = surchargeOwners.get(allocation.eventSurchargeId) ?? null;
      if (ownerId === null) {
        throw new ApiError(
          400,
          "INVALID_INPUT",
          "An allocation source does not belong to an order.",
        );
      }
      owners.set(key, ownerId);
      continue;
    }
    const ownerId = rentalOwners.get(allocation.roomRentalId ?? 0) ?? null;
    if (ownerId === null) {
      throw new ApiError(
        400,
        "INVALID_INPUT",
        "An allocation source does not belong to an order.",
      );
    }
    owners.set(key, ownerId);
  }
  return owners;
}

function buildReconciliationDueBySource(
  summaries: ReadonlyMap<number, PaymentSourcesDto>,
): Map<string, number> {
  const dueBySource = new Map<string, number>();
  for (const [orderId, summary] of summaries) {
    for (const [key, due] of buildDueBySource(orderId, summary)) {
      dueBySource.set(key, due);
    }
  }
  return dueBySource;
}

function validateReconciliationAllocations(
  transactionAmount: number,
  allocations: readonly CashAllocationInput[],
  dueBySource: ReadonlyMap<string, number>,
): Map<string, number> {
  const requestedBySource = new Map<string, number>();
  let requestedTotal = 0;
  for (const allocation of allocations) {
    const key = paymentAllocationSourceKey(allocation);
    if (!dueBySource.has(key)) {
      throw new ApiError(
        400,
        "INVALID_INPUT",
        "An allocation source does not belong to the requested order.",
      );
    }
    if (requestedBySource.has(key)) {
      throw new ApiError(
        400,
        "INVALID_INPUT",
        "Allocations must target distinct sources.",
      );
    }
    requestedBySource.set(key, allocation.amount);
    requestedTotal += allocation.amount;
  }
  if (requestedTotal !== transactionAmount) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      "Allocations must sum to the transaction amount.",
    );
  }
  for (const [key, requested] of requestedBySource) {
    const due = dueBySource.get(key) ?? 0;
    if (requested > due) {
      throw new ApiError(
        409,
        "PAYMENT_EXCEEDS_DUE",
        "An allocation exceeds the remaining due for its source.",
      );
    }
  }
  return requestedBySource;
}

function fullyPaidTargetOrderIds(
  orderIds: readonly number[],
  summaries: ReadonlyMap<number, PaymentSourcesDto>,
  dueBySource: ReadonlyMap<string, number>,
  requestedBySource: ReadonlyMap<string, number>,
): number[] {
  const remainingDue = new Map(dueBySource);
  for (const [key, requested] of requestedBySource) {
    remainingDue.set(key, (remainingDue.get(key) ?? 0) - requested);
  }
  const fullyPaid: number[] = [];
  for (const orderId of orderIds) {
    const summary = summaries.get(orderId);
    if (summary === undefined) continue;
    const sourceKeys = [...buildDueBySource(orderId, summary).keys()];
    if (sourceKeys.every((key) => (remainingDue.get(key) ?? 0) === 0)) {
      fullyPaid.push(orderId);
    }
  }
  return fullyPaid;
}

function presentReconciliationResolution(
  row: ReconciliationResolutionRow,
  fullyPaidOrderIds: readonly number[],
): ReconciliationResolutionDto {
  if (row.receivedInShiftId === null || row.reconciliationNote === null) {
    throw new Error(
      `Reconciled payment transaction ${row.id} is missing its shift or note.`,
    );
  }
  return {
    transactionId: row.id,
    status: "SUCCEEDED",
    method: row.method,
    amount: row.amount,
    bankReference: row.bankReference,
    transferContent: row.transferContent,
    receivedInShiftId: row.receivedInShiftId,
    reconciliationNote: row.reconciliationNote,
    allocations: row.paymentAllocations,
    fullyPaidOrderIds: [...fullyPaidOrderIds],
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Resolve one `RECONCILIATION_REQUIRED` collection case exactly once by
 * attaching the transaction to its payable sources. Locks follow the shared
 * payment order (open shift, payment transaction, ascending target orders), and
 * the status transition, allocations, target order `PAID` updates, and
 * `PAYMENT_CONFIRMED` audit commit in one transaction.
 */
export function reconcilePaymentTransaction(
  token: string,
  transactionId: number,
  input: ReconcilePaymentInput,
): Promise<ReconciliationResolutionDto> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, PAYMENTS_RECONCILE_PERMISSION);
    const locks = await acquirePaymentLocks(tx, {
      requireShift: false,
      lockOpenShift: true,
      transactionId,
    });
    const lockedTransaction = locks.transaction;
    if (lockedTransaction === null) {
      throw new ApiError(404, "PAYMENT_TRANSACTION_NOT_FOUND");
    }
    if (
      lockedTransaction.kind !== "COLLECTION" ||
      lockedTransaction.status !== "RECONCILIATION_REQUIRED"
    ) {
      throw new ApiError(409, "PAYMENT_NOT_RECONCILABLE");
    }
    if ((await countTransactionAllocations(tx, transactionId)) > 0) {
      throw new ApiError(409, "PAYMENT_NOT_RECONCILABLE");
    }
    const shiftId = resolveReconciliationShiftId(
      locks.shift?.id ?? null,
      lockedTransaction.receivedInShiftId,
    );
    const ownersBySource = await resolveAllocationOwners(tx, input.allocations);
    const orderIds = [...new Set(ownersBySource.values())].toSorted(
      (left, right) => left - right,
    );
    await lockOrderRows(tx, orderIds);
    const summaries = new Map<number, PaymentSourcesDto>();
    for (const orderId of orderIds) {
      const record = await findOrderPaymentSources(tx, orderId); // NOSONAR -- sequential reads share one interactive transaction connection.
      if (record === null) {
        throw new ApiError(
          400,
          "INVALID_INPUT",
          "An allocation source does not belong to an order.",
        );
      }
      if (record.order.status === "CANCELLED") {
        throw new ApiError(409, "ORDER_CANCELLED");
      }
      summaries.set(orderId, summarizePaymentSources(record));
    }
    const dueBySource = buildReconciliationDueBySource(summaries);
    const requestedBySource = validateReconciliationAllocations(
      lockedTransaction.amount,
      input.allocations,
      dueBySource,
    );
    const row = await resolveReconciliationTransactionRow(tx, {
      transactionId,
      receivedInShiftId: shiftId,
      reconciliationNote: input.reconciliationNote,
      allocations: input.allocations.map((allocation) => ({
        amount: allocation.amount,
        orderId: allocation.orderId ?? null,
        eventSurchargeId: allocation.eventSurchargeId ?? null,
        roomRentalId: allocation.roomRentalId ?? null,
      })),
    });
    const fullyPaidOrderIds = fullyPaidTargetOrderIds(
      orderIds,
      summaries,
      dueBySource,
      requestedBySource,
    );
    await markOrdersPaid(tx, fullyPaidOrderIds);
    const paidItems = settledPaidItems(
      await findSettledItemsForOrders(tx, fullyPaidOrderIds),
    );
    await audit(
      tx,
      buildPaymentConfirmedAudit({
        transactionId: row.id,
        employeeId: actor.id,
        fullyPaidOrderIds,
        paidItems,
      }),
    );
    return presentReconciliationResolution(row, fullyPaidOrderIds);
  });
}
