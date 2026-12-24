import type { Prisma } from "../../generated/prisma/client.ts";
import type {
  PaymentMethod,
  TransactionKind,
  TransactionStatus,
} from "../../generated/prisma/enums.ts";
import type { Transaction } from "../../database/transaction.ts";
import { pageOffset } from "../../common/pagination.ts";

const orderPaymentSourceFields = {
  id: true,
  serviceType: true,
  status: true,
  orderItems: {
    select: { quantity: true, cancelledQuantity: true, unitPrice: true },
  },
  eventSurcharges: {
    orderBy: { id: "asc" as const },
    select: { id: true, checkInId: true, unitPrice: true, amount: true },
  },
  roomRentals: {
    orderBy: { id: "asc" as const },
    select: {
      id: true,
      roomId: true,
      checkedInAt: true,
      checkedOutAt: true,
      amount: true,
    },
  },
} as const;

const allocationWithRefundsFields = {
  amount: true,
  orderId: true,
  eventSurchargeId: true,
  roomRentalId: true,
  refundRequests: {
    where: { status: "COMPLETED" as const },
    select: { amount: true },
  },
} as const;

const confirmedCollectionFields = {
  id: true,
  receivedInShiftId: true,
  method: true,
  amount: true,
  cashTendered: true,
  transferContent: true,
  bankReference: true,
  createdAt: true,
  paymentAllocations: {
    orderBy: { id: "asc" as const },
    select: {
      id: true,
      amount: true,
      orderId: true,
      eventSurchargeId: true,
      roomRentalId: true,
    },
  },
} as const;

const cashCollectionFields = {
  id: true,
  receivedInShiftId: true,
  kind: true,
  method: true,
  status: true,
  amount: true,
  cashTendered: true,
  requestKey: true,
  requestFingerprint: true,
  targetOrderId: true,
  createdAt: true,
  paymentAllocations: {
    orderBy: { id: "asc" as const },
    select: {
      id: true,
      amount: true,
      orderId: true,
      eventSurchargeId: true,
      roomRentalId: true,
    },
  },
} as const;

export type OrderPaymentSourceRow = Prisma.OrderGetPayload<{
  select: typeof orderPaymentSourceFields;
}>;

export type OrderSucceededAllocationRow = Prisma.PaymentAllocationGetPayload<{
  select: typeof allocationWithRefundsFields;
}>;

export type OrderPaymentSourcesRecord = {
  order: OrderPaymentSourceRow;
  allocations: OrderSucceededAllocationRow[];
};

/** Per-source confirmed collection sums for charge-adjustment decisions. */
export type SourceCollectionTotals = {
  eventSurcharges: Map<number, number>;
  roomRentals: Map<number, number>;
};

/**
 * Sum `SUCCEEDED` `COLLECTION` allocation amounts per event surcharge and room
 * rental. Both maps are keyed by source ID and omit sources with no collection.
 */
export async function sumConfirmedSourceCollectionTotals(
  tx: Transaction,
  source: {
    eventSurchargeIds: readonly number[];
    roomRentalIds: readonly number[];
  },
): Promise<SourceCollectionTotals> {
  const totals: SourceCollectionTotals = {
    eventSurcharges: new Map(),
    roomRentals: new Map(),
  };
  const scopes: Prisma.PaymentAllocationWhereInput[] = [];
  if (source.eventSurchargeIds.length > 0) {
    scopes.push({ eventSurchargeId: { in: [...source.eventSurchargeIds] } });
  }
  if (source.roomRentalIds.length > 0) {
    scopes.push({ roomRentalId: { in: [...source.roomRentalIds] } });
  }
  if (scopes.length === 0) return totals;
  const rows = await tx.paymentAllocation.findMany({
    where: {
      transaction: { kind: "COLLECTION", status: "SUCCEEDED" },
      OR: scopes,
    },
    select: { amount: true, eventSurchargeId: true, roomRentalId: true },
  });
  for (const row of rows) {
    if (row.eventSurchargeId !== null) {
      const current = totals.eventSurcharges.get(row.eventSurchargeId) ?? 0;
      totals.eventSurcharges.set(row.eventSurchargeId, current + row.amount);
    }
    if (row.roomRentalId !== null) {
      const current = totals.roomRentals.get(row.roomRentalId) ?? 0;
      totals.roomRentals.set(row.roomRentalId, current + row.amount);
    }
  }
  return totals;
}

export type ConfirmedCollectionRow = Prisma.PaymentTransactionGetPayload<{
  select: typeof confirmedCollectionFields;
}>;

export type LockedPaymentTransaction = {
  id: number;
  receivedInShiftId: number | null;
  kind: TransactionKind;
  method: PaymentMethod;
  amount: number;
  status: TransactionStatus;
  targetOrderId: number | null;
  bankReference: string | null;
  expiresAt: Date | null;
};

/**
 * Load one order's three payable sources together with every `SUCCEEDED`
 * `COLLECTION` allocation referencing the order, its event surcharges, or its
 * room rentals, and completed refunds against each allocation.
 */
export async function findOrderPaymentSources(
  tx: Transaction,
  orderId: number,
): Promise<OrderPaymentSourcesRecord | null> {
  const order = await tx.order.findUnique({
    where: { id: orderId },
    select: orderPaymentSourceFields,
  });
  if (order === null) return null;
  const allocations = await tx.paymentAllocation.findMany({
    where: {
      transaction: { kind: "COLLECTION", status: "SUCCEEDED" },
      OR: [
        { orderId },
        { eventSurcharge: { is: { orderId } } },
        { roomRental: { is: { roomChargeOrderId: orderId } } },
      ],
    },
    select: allocationWithRefundsFields,
  });
  return { order, allocations };
}

/** Lock one payment transaction row `FOR UPDATE` inside the caller's transaction. */
export async function lockPaymentTransactionRow(
  tx: Transaction,
  transactionId: number,
): Promise<LockedPaymentTransaction | null> {
  const [row] = await tx.$queryRaw<
    {
      id: number | bigint;
      receivedInShiftId: number | bigint | null;
      kind: TransactionKind;
      method: PaymentMethod;
      amount: number | bigint;
      status: TransactionStatus;
      targetOrderId: number | bigint | null;
      bankReference: string | null;
      expiresAt: Date | null;
    }[]
  >`
    SELECT id,
           received_in_shift_id AS receivedInShiftId,
           kind,
           method,
           amount,
           status,
           target_order_id AS targetOrderId,
           bank_reference AS bankReference,
           expires_at AS expiresAt
    FROM payment_transactions
    WHERE id = ${transactionId}
    FOR UPDATE`;
  if (row === undefined) return null;
  return {
    id: Number(row.id),
    receivedInShiftId:
      row.receivedInShiftId === null ? null : Number(row.receivedInShiftId),
    kind: row.kind,
    method: row.method,
    amount: Number(row.amount),
    status: row.status,
    targetOrderId:
      row.targetOrderId === null ? null : Number(row.targetOrderId),
    bankReference: row.bankReference,
    expiresAt: row.expiresAt,
  };
}

/** Read one confirmed collection transaction by ID for receipt issuance or display. */
export function findConfirmedCollectionRowById(
  tx: Transaction,
  transactionId: number,
): Promise<ConfirmedCollectionRow | null> {
  return tx.paymentTransaction.findFirst({
    where: { id: transactionId, kind: "COLLECTION", status: "SUCCEEDED" },
    select: confirmedCollectionFields,
  });
}

/** List confirmed collection transactions allocated to an order or its attached charges. */
export function listConfirmedCollectionRowsForOrder(
  tx: Transaction,
  orderId: number,
): Promise<ConfirmedCollectionRow[]> {
  return tx.paymentTransaction.findMany({
    where: {
      kind: "COLLECTION",
      status: "SUCCEEDED",
      paymentAllocations: {
        some: {
          OR: [
            { orderId },
            { eventSurcharge: { is: { orderId } } },
            { roomRental: { is: { roomChargeOrderId: orderId } } },
          ],
        },
      },
    },
    orderBy: { id: "asc" },
    select: confirmedCollectionFields,
  });
}

export type CashCollectionRow = Prisma.PaymentTransactionGetPayload<{
  select: typeof cashCollectionFields;
}>;

/** One committed cash collection looked up by its unique client request key. */
export function findCashCollectionByRequestKey(
  tx: Transaction,
  requestKey: string,
): Promise<CashCollectionRow | null> {
  return tx.paymentTransaction.findUnique({
    where: { requestKey },
    select: cashCollectionFields,
  });
}

const qrIntentFields = {
  id: true,
  receivedInShiftId: true,
  kind: true,
  method: true,
  status: true,
  amount: true,
  transferContent: true,
  requestKey: true,
  requestFingerprint: true,
  targetOrderId: true,
  expiresAt: true,
  qrPayload: true,
  createdAt: true,
} as const;

export type QrIntentRow = Prisma.PaymentTransactionGetPayload<{
  select: typeof qrIntentFields;
}>;

/** One committed QR payment intent looked up by its unique client request key. */
export function findQrIntentByRequestKey(
  tx: Transaction,
  requestKey: string,
): Promise<QrIntentRow | null> {
  return tx.paymentTransaction.findUnique({
    where: { requestKey },
    select: qrIntentFields,
  });
}

export function findOrderQrIntent(
  tx: Transaction,
  orderId: number,
  now: Date,
  transactionId?: number,
) {
  return tx.paymentTransaction.findFirst({
    where: {
      targetOrderId: orderId,
      kind: "COLLECTION",
      method: "BANK_TRANSFER",
      qrPayload: { not: null },
      ...(transactionId === undefined
        ? { status: "PENDING", expiresAt: { gt: now } }
        : { id: transactionId }),
    },
    orderBy: { id: "desc" },
    select: qrIntentFields,
  });
}

export type CreateQrIntentInput = {
  receivedInShiftId: number;
  amount: number;
  requestKey: string;
  requestFingerprint: string;
  targetOrderId: number;
  formatTransferContent: (intentId: number) => string;
  buildQrPayload: (transferContent: string) => string;
  expiresAt: Date;
};

/**
 * Insert one pending bank-transfer QR payment intent without creating
 * allocations, binding its transfer memo and persisted VietQR payload to its
 * assigned transaction ID inside the caller's transaction.
 */
export async function createQrIntentRow(
  tx: Transaction,
  input: CreateQrIntentInput,
): Promise<QrIntentRow> {
  const created = await tx.paymentTransaction.create({
    data: {
      receivedInShiftId: input.receivedInShiftId,
      kind: "COLLECTION",
      method: "BANK_TRANSFER",
      amount: input.amount,
      status: "PENDING",
      requestKey: input.requestKey,
      requestFingerprint: input.requestFingerprint,
      targetOrderId: input.targetOrderId,
      expiresAt: input.expiresAt,
    },
    select: { id: true },
  });
  const transferContent = input.formatTransferContent(created.id);
  const qrPayload = input.buildQrPayload(transferContent);
  return tx.paymentTransaction.update({
    where: { id: created.id },
    data: { transferContent, qrPayload },
    select: qrIntentFields,
  });
}

export type CreateCashCollectionInput = {
  receivedInShiftId: number;
  amount: number;
  cashTendered: number;
  requestKey: string;
  requestFingerprint: string;
  targetOrderId: number;
  allocations: Prisma.PaymentAllocationUncheckedCreateWithoutTransactionInput[];
};

/** Insert one succeeded cash collection and its source allocations atomically. */
export function createCashCollectionRow(
  tx: Transaction,
  input: CreateCashCollectionInput,
): Promise<CashCollectionRow> {
  return tx.paymentTransaction.create({
    data: {
      receivedInShiftId: input.receivedInShiftId,
      kind: "COLLECTION",
      method: "CASH",
      amount: input.amount,
      status: "SUCCEEDED",
      cashTendered: input.cashTendered,
      requestKey: input.requestKey,
      requestFingerprint: input.requestFingerprint,
      targetOrderId: input.targetOrderId,
      paymentAllocations: { create: input.allocations },
    },
    select: cashCollectionFields,
  });
}

/** Mark every fully settled target order PAID in one statement. */
export function markOrdersPaid(tx: Transaction, orderIds: readonly number[]) {
  if (orderIds.length === 0) return Promise.resolve({ count: 0 });
  return tx.order.updateMany({
    where: { id: { in: [...orderIds] } },
    data: { status: "PAID" },
  });
}

/** Non-cancelled quantities of every line on each fully settled order. */
export function findSettledItemsForOrders(
  tx: Transaction,
  orderIds: readonly number[],
) {
  if (orderIds.length === 0) return Promise.resolve([]);
  return tx.orderItem.findMany({
    where: { orderId: { in: [...orderIds] } },
    orderBy: { id: "asc" },
    select: { id: true, quantity: true, cancelledQuantity: true },
  });
}

/** Check whether a bank reference already exists in the ledger (case-sensitive unique index). */
export function findTransactionIdByBankReference(
  tx: Transaction,
  bankReference: string,
) {
  return tx.paymentTransaction.findUnique({
    where: { bankReference },
    select: { id: true },
  });
}

export type PendingQrIntentCandidate = {
  id: number;
  amount: number;
  expiresAt: Date | null;
  receivedInShiftId: number | null;
};

/** List pending bank-transfer collection intents targeting one order, oldest first. */
export function findPendingQrIntentsForOrder(
  tx: Transaction,
  orderId: number,
): Promise<PendingQrIntentCandidate[]> {
  return tx.paymentTransaction.findMany({
    where: {
      targetOrderId: orderId,
      kind: "COLLECTION",
      method: "BANK_TRANSFER",
      status: "PENDING",
      bankReference: null,
    },
    orderBy: { id: "asc" },
    select: {
      id: true,
      amount: true,
      expiresAt: true,
      receivedInShiftId: true,
    },
  });
}

export type ConfirmQrIntentInput = {
  intentId: number;
  receivedInShiftId: number;
  allocations: Prisma.PaymentAllocationUncheckedCreateWithoutTransactionInput[];
};

/**
 * Settle a locked QR intent whose bank evidence has already been recorded.
 * Preserves `transferContent` so replays of the intent creation return the
 * original VietQR payload unchanged.
 */
export function confirmQrIntentRow(
  tx: Transaction,
  input: ConfirmQrIntentInput,
) {
  return tx.paymentTransaction.update({
    where: { id: input.intentId },
    data: {
      status: "SUCCEEDED",
      receivedInShiftId: input.receivedInShiftId,
      reconciliationNote: null,
      paymentAllocations: { create: input.allocations },
    },
    select: { id: true, status: true },
  });
}

export function recordQrIntentBankEvidence(
  tx: Transaction,
  intentId: number,
  evidence: {
    receivedInShiftId: number | null;
    bankReference: string;
    webhookPayloadHash: string;
    reconciliationNote: string;
  },
) {
  return tx.paymentTransaction.update({
    where: { id: intentId },
    data: { ...evidence, status: "RECONCILIATION_REQUIRED" },
    select: { id: true },
  });
}

export function updateReconciliationNote(tx: Transaction, id: number, note: string) {
  return tx.paymentTransaction.update({
    where: { id },
    data: { reconciliationNote: note },
    select: { id: true },
  });
}

function orderReconciliationFilter(orderId: number) {
  return {
    targetOrderId: orderId,
    kind: "COLLECTION",
    status: "RECONCILIATION_REQUIRED",
  } as const;
}

export function findOrderReconciliationId(tx: Transaction, orderId: number) {
  return tx.paymentTransaction.findFirst({
    where: orderReconciliationFilter(orderId),
    select: { id: true },
  });
}

export function listOrderReconciliationTransactions(tx: Transaction, orderId: number) {
  return tx.paymentTransaction.findMany({
    where: orderReconciliationFilter(orderId),
    orderBy: { id: "desc" },
    select: { id: true, method: true, amount: true },
  });
}

export type CreateReconciliationTransactionInput = {
  receivedInShiftId: number | null;
  amount: number;
  bankReference: string;
  webhookPayloadHash: string;
  transferContent: string | null;
  targetOrderId: number | null;
  reconciliationNote: string;
};

/**
 * Record an authenticated bank transfer that could not be cleanly applied to an
 * order so staff can reconcile it manually without losing evidence.
 */
export function createReconciliationTransactionRow(
  tx: Transaction,
  input: CreateReconciliationTransactionInput,
) {
  return tx.paymentTransaction.create({
    data: {
      receivedInShiftId: input.receivedInShiftId,
      kind: "COLLECTION",
      method: "BANK_TRANSFER",
      amount: input.amount,
      status: "RECONCILIATION_REQUIRED",
      bankReference: input.bankReference,
      webhookPayloadHash: input.webhookPayloadHash,
      transferContent: input.transferContent,
      targetOrderId: input.targetOrderId,
      reconciliationNote: input.reconciliationNote,
    },
    select: { id: true, status: true },
  });
}

const reconciliationItemFields = {
  id: true,
  method: true,
  amount: true,
  bankReference: true,
  transferContent: true,
  receivedInShiftId: true,
  reconciliationNote: true,
  createdAt: true,
  updatedAt: true,
} as const;

export type ReconciliationItemRow = Prisma.PaymentTransactionGetPayload<{
  select: typeof reconciliationItemFields;
}>;

const reconciliationResolutionFields = {
  ...reconciliationItemFields,
  status: true,
  paymentAllocations: {
    orderBy: { id: "asc" as const },
    select: {
      id: true,
      amount: true,
      orderId: true,
      eventSurchargeId: true,
      roomRentalId: true,
    },
  },
} as const;

export type ReconciliationResolutionRow = Prisma.PaymentTransactionGetPayload<{
  select: typeof reconciliationResolutionFields;
}>;

/**
 * One newest-first page of unresolved reconciliation cases and the matching
 * total. The caller reads both inside one `RepeatableRead` transaction so the
 * page and total share a snapshot, and the unique ID tie-breaker keeps
 * consecutive pages stable when timestamps match.
 */
export async function findReconciliationPage(
  tx: Transaction,
  query: { page: number; pageSize: number },
) {
  const where = {
    kind: "COLLECTION" as const,
    status: "RECONCILIATION_REQUIRED" as const,
  };
  const rows = await tx.paymentTransaction.findMany({
    where,
    select: reconciliationItemFields,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: pageOffset(query),
    take: query.pageSize,
  });
  const count = await tx.paymentTransaction.count({ where });
  return { rows, count };
}

export function countTransactionAllocations(
  tx: Transaction,
  transactionId: number,
): Promise<number> {
  return tx.paymentAllocation.count({ where: { transactionId } });
}

export function markBankTransferReturned(tx: Transaction, transactionId: number) {
  return tx.paymentTransaction.update({
    where: { id: transactionId },
    data: { status: "RETURNED" },
    select: { id: true },
  });
}

export function findEventSurchargeOrderIds(
  tx: Transaction,
  eventSurchargeIds: readonly number[],
) {
  if (eventSurchargeIds.length === 0) return Promise.resolve([]);
  return tx.eventSurcharge.findMany({
    where: { id: { in: [...eventSurchargeIds] } },
    select: { id: true, orderId: true },
  });
}

export function findRoomRentalChargeOrderIds(
  tx: Transaction,
  roomRentalIds: readonly number[],
) {
  if (roomRentalIds.length === 0) return Promise.resolve([]);
  return tx.roomRental.findMany({
    where: { id: { in: [...roomRentalIds] } },
    select: { id: true, roomChargeOrderId: true },
  });
}

/** Room rental IDs whose room charge is attached to one order. */
export async function findOrderRoomRentalIds(
  tx: Transaction,
  orderId: number,
): Promise<number[]> {
  const rows = await tx.roomRental.findMany({
    where: { roomChargeOrderId: orderId },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

export type ResolveReconciliationInput = {
  transactionId: number;
  receivedInShiftId: number;
  reconciliationNote: string;
  allocations: Prisma.PaymentAllocationUncheckedCreateWithoutTransactionInput[];
};

/**
 * Mark one locked reconciliation case `SUCCEEDED`, stamp its final shift and
 * staff note, and attach its source allocations in the caller's transaction.
 */
export function resolveReconciliationTransactionRow(
  tx: Transaction,
  input: ResolveReconciliationInput,
): Promise<ReconciliationResolutionRow> {
  return tx.paymentTransaction.update({
    where: { id: input.transactionId },
    data: {
      status: "SUCCEEDED",
      receivedInShiftId: input.receivedInShiftId,
      reconciliationNote: input.reconciliationNote,
      paymentAllocations: { create: input.allocations },
    },
    select: reconciliationResolutionFields,
  });
}
