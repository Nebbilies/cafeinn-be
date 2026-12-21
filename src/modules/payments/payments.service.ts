import { createHash } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { formatOrderCode } from "../../common/utils/order-code.ts";
import {
  vietQrAccountNumberSchema,
  vietQrBankBinSchema,
  type PaymentConfig,
} from "../../config/env.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import { authorize } from "../auth/auth.service.ts";
import { PAYMENTS_MANAGE_PERMISSION } from "./payments.constants.ts";
import { buildPaymentConfirmedAudit } from "./payments.audit.ts";
import { acquirePaymentLocks } from "./payments.locks.ts";
import {
  createCashCollectionRow,
  createQrIntentRow,
  findCashCollectionByRequestKey,
  findOrderPaymentSources,
  findOrderSettledItems,
  findQrIntentByRequestKey,
  markOrderPaid,
  type CashCollectionRow,
  type OrderPaymentSourcesRecord,
  type QrIntentRow,
} from "./payments.repository.ts";
import type {
  CashAllocationInput,
  CashCollectionDto,
  CashCollectionInput,
  PaymentSourcesDto,
  QrIntentDto,
  QrIntentInput,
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
  if (allocation.orderId !== undefined) {
    if (allocation.orderId !== orderId) {
      throw new ApiError(
        400,
        "INVALID_INPUT",
        "A direct order allocation must target the requested order.",
      );
    }
    return `order:${orderId}`;
  }
  if (allocation.eventSurchargeId !== undefined) {
    return `surcharge:${allocation.eventSurchargeId}`;
  }
  return `rental:${allocation.roomRentalId ?? 0}`;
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

function isPendingQrIntent(row: QrIntentRow): boolean {
  return (
    row.kind === "COLLECTION" &&
    row.method === "BANK_TRANSFER" &&
    row.status === "PENDING"
  );
}

function presentQrIntent(
  row: QrIntentRow,
  orderId: number,
  config: ResolvedVietQrConfig,
): QrIntentDto {
  if (
    row.receivedInShiftId === null ||
    row.targetOrderId === null ||
    row.requestKey === null ||
    row.transferContent === null ||
    row.expiresAt === null
  ) {
    throw new Error(`QR payment intent transaction ${row.id} is incomplete.`);
  }
  if (!isPendingQrIntent(row) || row.targetOrderId !== orderId) {
    throw new Error(`Payment transaction ${row.id} is not a pending QR intent.`);
  }
  return {
    transactionId: row.id,
    orderId,
    orderCode: formatOrderCode(orderId),
    amount: row.amount,
    status: "PENDING",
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
    throw paymentRequestConflict(isPendingQrIntent(existing));
  }
  if (!isPendingQrIntent(existing) || existing.targetOrderId !== orderId) {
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
