import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { createLogger, resolveLogLevel } from "../../common/logger.ts";
import { formatOrderCode } from "../../common/utils/order-code.ts";
import { isUniqueConflict } from "../../common/utils/prisma-errors.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import { sendMail } from "../notifications/mail.service.ts";
import {
  buildReceiptDeliveredAudit,
  buildReceiptIssuedAudit,
  buildReceiptReprintedAudit,
} from "./payments.audit.ts";
import {
  INTERNAL_RECEIPT_DISCLAIMER,
  INTERNAL_RECEIPT_LABEL,
  PAYMENTS_MANAGE_PERMISSION,
  PAYMENT_ERROR_CODES,
  RECEIPT_CLAIM_RELEASE_DELAYS_MS,
  RECEIPT_TRANSACTION_CODE_MIN_DIGITS,
  RECEIPT_TRANSACTION_CODE_PREFIX,
} from "./payments.constants.ts";
import {
  claimOriginalReceiptDelivery,
  createReceiptRow,
  findPersistedReceipt,
  findReceiptWithSources,
  markOriginalReceiptDelivered,
  releaseOriginalReceiptDeliveryClaim,
  setReceiptSnapshotIfMissing,
  type PersistedReceiptRow,
  type ReceiptSourceAllocation,
  type ReceiptSourceRow,
} from "./payments.receipt.repository.ts";
import type {
  ReceiptCopyKind,
  ReceiptDeliveryInput,
  ReceiptDeliveryResultDto,
  ReceiptDto,
  ReceiptItemGroupDto,
  ReceiptMailer,
  ReceiptMailMessage,
  ReceiptPaymentDetailsDto,
  ReceiptPrintDispatcher,
  ReceiptRoomChargeLineDto,
  ReceiptServiceDeps,
  ReceiptSurchargeLineDto,
} from "./payments.receipt.types.ts";
import { buildActiveOrderItemLines } from "./payments.lines.ts";
import { receiptSnapshotSchema } from "./payments.schema.ts";

const RECEIPT_DELIVERY_FAILED_MESSAGE =
  "Receipt delivery failed. The receipt record is preserved and delivery may be retried.";
let deliveryLogger: ReturnType<typeof createLogger> | undefined;

type AllocationSourceKind = "ORDER" | "SURCHARGE" | "ROOM_RENTAL";

/** Categorized by the first non-null source column, matching payment summaries. */
function allocationSourceKind(
  allocation: ReceiptSourceAllocation,
): AllocationSourceKind {
  if (allocation.orderId !== null) return "ORDER";
  if (allocation.eventSurchargeId !== null) return "SURCHARGE";
  return "ROOM_RENTAL";
}

/** Public transaction code printed on the receipt, for example `TX000042`. */
function formatReceiptTransactionCode(transactionId: number): string {
  return (
    RECEIPT_TRANSACTION_CODE_PREFIX +
    String(transactionId).padStart(RECEIPT_TRANSACTION_CODE_MIN_DIGITS, "0")
  );
}

function assertConfirmedCollection(payment: ReceiptSourceRow): void {
  if (payment.kind !== "COLLECTION" || payment.status !== "SUCCEEDED") {
    throw new Error(
      `Payment transaction ${payment.id} is not a confirmed collection.`,
    );
  }
}

function groupAllocations<T extends { allocatedAmount: number }>(
  allocations: readonly ReceiptSourceAllocation[],
  kind: AllocationSourceKind,
  build: (allocation: ReceiptSourceAllocation) => { key: number; line: T } | null,
  sortKey: (line: T) => number,
): T[] {
  const lines = new Map<number, T>();
  for (const allocation of allocations) {
    if (allocationSourceKind(allocation) !== kind) continue;
    const built = build(allocation);
    if (built === null) continue;
    const existing = lines.get(built.key);
    if (existing === undefined) {
      lines.set(built.key, built.line);
      continue;
    }
    existing.allocatedAmount += allocation.amount;
  }
  return [...lines.values()].sort(
    (left, right) => sortKey(left) - sortKey(right),
  );
}

/** One item group per allocated order, ascending by order ID. */
function receiptItemGroups(
  allocations: readonly ReceiptSourceAllocation[],
): ReceiptItemGroupDto[] {
  return groupAllocations(
    allocations,
    "ORDER",
    (allocation) => {
      const orderId = allocation.orderId;
      if (orderId === null) return null;
      const order = allocation.order;
      if (order?.id !== orderId) {
        throw new Error(
          `Payment allocation ${allocation.id} is missing its order.`,
        );
      }
      return {
        key: orderId,
        line: {
          orderId,
          orderCode: formatOrderCode(orderId),
          allocatedAmount: allocation.amount,
          lines: buildActiveOrderItemLines(order.orderItems),
        },
      };
    },
    (line) => line.orderId,
  );
}

/** One surcharge line per allocated event surcharge, ascending by ID. */
function receiptSurchargeLines(
  allocations: readonly ReceiptSourceAllocation[],
): ReceiptSurchargeLineDto[] {
  return groupAllocations(
    allocations,
    "SURCHARGE",
    (allocation) => {
      const surcharge = allocation.eventSurcharge;
      if (surcharge?.id !== allocation.eventSurchargeId) {
        throw new Error(
          `Payment allocation ${allocation.id} is missing its event surcharge.`,
        );
      }
      if (surcharge.orderId === null) {
        throw new Error(
          `Event surcharge ${surcharge.id} is not attached to an order.`,
        );
      }
      return {
        key: surcharge.id,
        line: {
          eventSurchargeId: surcharge.id,
          orderId: surcharge.orderId,
          orderCode: formatOrderCode(surcharge.orderId),
          checkInId: surcharge.checkInId,
          unitPrice: surcharge.unitPrice,
          amount: surcharge.amount,
          allocatedAmount: allocation.amount,
        },
      };
    },
    (line) => line.eventSurchargeId,
  );
}

/** One room charge line per allocated rental, ascending by rental ID. */
function receiptRoomChargeLines(
  allocations: readonly ReceiptSourceAllocation[],
): ReceiptRoomChargeLineDto[] {
  return groupAllocations(
    allocations,
    "ROOM_RENTAL",
    (allocation) => {
      const rental = allocation.roomRental;
      if (rental?.id !== allocation.roomRentalId) {
        throw new Error(
          `Payment allocation ${allocation.id} is missing its room rental.`,
        );
      }
      if (rental.roomChargeOrderId === null) {
        throw new Error(
          `Room rental ${rental.id} is not attached to an order.`,
        );
      }
      return {
        key: rental.id,
        line: {
          roomRentalId: rental.id,
          orderId: rental.roomChargeOrderId,
          orderCode: formatOrderCode(rental.roomChargeOrderId),
          roomId: rental.roomId,
          roomCode: rental.room.code,
          roomName: rental.room.name,
          checkedInAt: rental.checkedInAt.toISOString(),
          checkedOutAt: rental.checkedOutAt?.toISOString() ?? null,
          amount: rental.amount ?? 0,
          allocatedAmount: allocation.amount,
        },
      };
    },
    (line) => line.roomRentalId,
  );
}

function receiptPaymentDetails(
  payment: ReceiptSourceRow,
): ReceiptPaymentDetailsDto {
  if (payment.method !== "CASH") {
    return {
      method: "BANK_TRANSFER",
      cashTendered: null,
      change: null,
      transferContent: payment.transferContent,
      bankReference: payment.bankReference,
    };
  }
  if (payment.cashTendered === null) {
    throw new Error(
      `Cash collection transaction ${payment.id} is missing cashTendered.`,
    );
  }
  return {
    method: "CASH",
    cashTendered: payment.cashTendered,
    change: payment.cashTendered - payment.amount,
    transferContent: null,
    bankReference: null,
  };
}

function sumAllocatedAmount(
  lines: readonly { allocatedAmount: number }[],
): number {
  return lines.reduce((total, line) => total + line.allocatedAmount, 0);
}

type ReceiptSnapshot = Pick<
  ReceiptDto,
  "transactionCreatedAt" | "payment" | "groups" | "totals"
>;

function buildReceiptSnapshot(row: ReceiptSourceRow): ReceiptSnapshot {
  assertConfirmedCollection(row);
  const items = receiptItemGroups(row.paymentAllocations);
  const surcharges = receiptSurchargeLines(row.paymentAllocations);
  const roomCharges = receiptRoomChargeLines(row.paymentAllocations);
  const itemsAmount = sumAllocatedAmount(items);
  const surchargesAmount = sumAllocatedAmount(surcharges);
  const roomChargesAmount = sumAllocatedAmount(roomCharges);
  const discountAmount = 0;
  const reconciledAmount =
    itemsAmount + surchargesAmount + roomChargesAmount - discountAmount;
  if (reconciledAmount !== row.amount) {
    throw new Error(
      `Receipt for transaction ${row.id} allocates ${reconciledAmount} against transaction amount ${row.amount}.`,
    );
  }
  return {
    transactionCreatedAt: row.createdAt.toISOString(),
    payment: receiptPaymentDetails(row),
    groups: {
      items,
      surcharges,
      roomCharges,
      discounts: [],
    },
    totals: {
      itemsAmount,
      surchargesAmount,
      roomChargesAmount,
      discountAmount,
      transactionAmount: row.amount,
    },
  };
}

/** Freeze the current receipt evidence, preserving any snapshot already stored. */
export async function persistMissingReceiptSnapshot(
  tx: Transaction,
  transactionId: number,
): Promise<boolean> {
  const row = await findReceiptWithSources(tx, transactionId);
  if (!row?.receipt) throw receiptNotFound();
  if (row.receipt.snapshot !== null) return false;

  const snapshot = receiptSnapshotSchema.parse(buildReceiptSnapshot(row));
  return setReceiptSnapshotIfMissing(tx, row.receipt.id, snapshot);
}

function assembleReceiptDto(
  receiptId: number,
  transactionId: number,
  issuedAt: Date,
  snapshot: ReceiptSnapshot,
  copyKind: ReceiptCopyKind,
): ReceiptDto {
  return {
    receiptId,
    transactionId,
    transactionCode: formatReceiptTransactionCode(transactionId),
    issuedAt: issuedAt.toISOString(),
    transactionCreatedAt: snapshot.transactionCreatedAt,
    documentLabel: INTERNAL_RECEIPT_LABEL,
    isLegalInvoice: false,
    disclaimer: INTERNAL_RECEIPT_DISCLAIMER,
    copyKind,
    isCopy: copyKind === "COPY",
    currency: "VND",
    payment: snapshot.payment,
    groups: snapshot.groups,
    totals: snapshot.totals,
  };
}

/**
 * Render one receipt from its persisted issuance-time snapshot, falling back to
 * live allocation sources only for pre-migration rows without a stored snapshot.
 */
function renderReceipt(
  row: ReceiptSourceRow,
  copyKind: ReceiptCopyKind,
): ReceiptDto {
  const receipt = row.receipt;
  if (receipt === null) throw receiptNotFound();
  const snapshot =
    receipt.snapshot === null
      ? buildReceiptSnapshot(row)
      : receiptSnapshotSchema.parse(receipt.snapshot);
  return assembleReceiptDto(
    receipt.id,
    row.id,
    receipt.createdAt,
    snapshot,
    copyKind,
  );
}

function formatVnd(amount: number): string {
  return `${amount} VND`;
}

function itemGroupText(group: ReceiptItemGroupDto): string[] {
  const lines = [
    `${group.orderCode} items (allocated ${formatVnd(group.allocatedAmount)})`,
  ];
  for (const line of group.lines) {
    lines.push(
      `  ${line.quantity} x ${line.menuItemName} @ ${formatVnd(line.unitPrice)} = ${formatVnd(line.lineTotal)}`,
    );
  }
  return lines;
}

function paymentDetailsText(payment: ReceiptPaymentDetailsDto): string {
  if (payment.method === "CASH") {
    return `Cash tendered: ${formatVnd(payment.cashTendered ?? 0)}; change: ${formatVnd(payment.change ?? 0)}`;
  }
  return `Bank transfer content: ${payment.transferContent ?? "-"}; bank reference: ${payment.bankReference ?? "-"}`;
}

/** Plain-text receipt summary delivered by email. */
function receiptMailText(receipt: ReceiptDto): string {
  const lines = [
    `${INTERNAL_RECEIPT_LABEL} ${receipt.transactionCode} (${receipt.copyKind})`,
    `Issued at: ${receipt.issuedAt}`,
    `Transaction time: ${receipt.transactionCreatedAt}`,
  ];
  if (receipt.groups.items.length === 0) {
    lines.push("", "Items: none");
  } else {
    lines.push("", "Items");
    for (const group of receipt.groups.items) {
      lines.push(...itemGroupText(group));
    }
  }
  if (receipt.groups.surcharges.length === 0) {
    lines.push("", "Event surcharges: none");
  } else {
    lines.push("", "Event surcharges");
    for (const surcharge of receipt.groups.surcharges) {
      lines.push(
        `  ${surcharge.orderCode} surcharge ${surcharge.eventSurchargeId}: ${formatVnd(surcharge.amount)} (allocated ${formatVnd(surcharge.allocatedAmount)})`,
      );
    }
  }
  if (receipt.groups.roomCharges.length === 0) {
    lines.push("", "Room charges: none");
  } else {
    lines.push("", "Room charges");
    for (const charge of receipt.groups.roomCharges) {
      lines.push(
        `  ${charge.orderCode} room ${charge.roomCode} ${charge.roomName}: ${formatVnd(charge.amount)} (allocated ${formatVnd(charge.allocatedAmount)})`,
      );
    }
  }
  lines.push(
    "",
    `Items total: ${formatVnd(receipt.totals.itemsAmount)}`,
    `Surcharges total: ${formatVnd(receipt.totals.surchargesAmount)}`,
    `Room charges total: ${formatVnd(receipt.totals.roomChargesAmount)}`,
    `Discount total: ${formatVnd(receipt.totals.discountAmount)}`,
    `Total: ${formatVnd(receipt.totals.transactionAmount)}`,
    paymentDetailsText(receipt.payment),
    "",
    receipt.disclaimer,
  );
  return lines.join("\n");
}

function receiptConflict(): ApiError {
  return new ApiError(
    409,
    PAYMENT_ERROR_CODES.RECEIPT_EXISTS,
    "A receipt already exists for this payment transaction.",
  );
}

function receiptNotFound(): ApiError {
  return new ApiError(
    404,
    PAYMENT_ERROR_CODES.RECEIPT_NOT_FOUND,
    "No receipt exists for this payment transaction.",
  );
}

async function createReceiptOrConflict(
  tx: Transaction,
  transactionId: number,
  snapshot: ReceiptSnapshot,
): Promise<{ id: number; createdAt: Date }> {
  try {
    return await createReceiptRow(tx, transactionId, snapshot);
  } catch (error) {
    if (isUniqueConflict(error)) throw receiptConflict();
    throw error;
  }
}

async function renderPersistedReceipt(
  tx: Transaction,
  persisted: PersistedReceiptRow,
  copyKind: ReceiptCopyKind,
): Promise<ReceiptDto> {
  if (persisted.snapshot !== null) {
    return assembleReceiptDto(
      persisted.id,
      persisted.transactionId,
      persisted.createdAt,
      receiptSnapshotSchema.parse(persisted.snapshot),
      copyKind,
    );
  }
  const row = await findReceiptWithSources(tx, persisted.transactionId);
  if (!row?.receipt) throw receiptNotFound();
  return renderReceipt(row, copyKind);
}

async function loadRenderedReceipt(
  tx: Transaction,
  transactionId: number,
  copyKind: ReceiptCopyKind,
): Promise<ReceiptDto> {
  const persisted = await findPersistedReceipt(tx, transactionId);
  if (persisted === null) throw receiptNotFound();
  return renderPersistedReceipt(tx, persisted, copyKind);
}

/**
 * Issue the original internal receipt for a confirmed collection transaction.
 * The transaction snapshot, the unique receipt insert, and the `RECEIPT_ISSUED`
 * audit commit together; a duplicate receipt is rejected with
 * `409 RECEIPT_EXISTS`, including a concurrent insert that fails the unique
 * constraint.
 */
export function issueReceipt(
  token: string,
  transactionId: number,
): Promise<ReceiptDto> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
    const row = await findReceiptWithSources(tx, transactionId);
    if (row === null) {
      throw new ApiError(
        404,
        PAYMENT_ERROR_CODES.PAYMENT_TRANSACTION_NOT_FOUND,
        "Payment transaction not found.",
      );
    }
    if (row.kind !== "COLLECTION" || row.status !== "SUCCEEDED") {
      throw new ApiError(
        409,
        PAYMENT_ERROR_CODES.TRANSACTION_NOT_CONFIRMED,
        "Only a confirmed collection transaction can be receipted.",
      );
    }
    if (row.receipt !== null) throw receiptConflict();
    const snapshot = buildReceiptSnapshot(row);
    const receipt = await createReceiptOrConflict(tx, transactionId, snapshot);
    await audit(
      tx,
      buildReceiptIssuedAudit({
        receiptId: receipt.id,
        transactionId,
        employeeId: actor.id,
        amount: row.amount,
      }),
    );
    return assembleReceiptDto(
      receipt.id,
      transactionId,
      receipt.createdAt,
      snapshot,
      "ORIGINAL",
    );
  }, "RepeatableRead");
}

/**
 * Read the already issued original receipt from one `RepeatableRead` snapshot
 * without writing an audit entry.
 */
export function readReceipt(
  token: string,
  transactionId: number,
): Promise<ReceiptDto> {
  return transaction(async (tx) => {
    await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
    return loadRenderedReceipt(tx, transactionId, "ORIGINAL");
  }, "RepeatableRead");
}

/**
 * Render an audited copy of an existing receipt. Every call writes a
 * `RECEIPT_REPRINTED` entry and never creates a second receipt or payment
 * transaction.
 */
export function reprintReceipt(
  token: string,
  transactionId: number,
): Promise<ReceiptDto> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
    const persisted = await findPersistedReceipt(tx, transactionId);
    if (persisted === null) throw receiptNotFound();
    await audit(
      tx,
      buildReceiptReprintedAudit({
        receiptId: persisted.id,
        transactionId,
        employeeId: actor.id,
        amount: persisted.transaction.amount,
      }),
    );
    return renderPersistedReceipt(tx, persisted, "COPY");
  }, "RepeatableRead");
}

async function dispatchDelivery(
  action: () => Promise<void>,
): Promise<void> {
  try {
    await action();
  } catch (err) {
    deliveryLogger ??= createLogger(resolveLogLevel());
    deliveryLogger.warn({ err }, "Receipt delivery side effect failed.");
    throw new ApiError(
      502,
      PAYMENT_ERROR_CODES.RECEIPT_DELIVERY_FAILED,
      RECEIPT_DELIVERY_FAILED_MESSAGE,
    );
  }
}

function sendReceiptEmail(
  recipient: string,
  receipt: ReceiptDto,
  mailer: ReceiptMailer | undefined,
): Promise<void> {
  const message: ReceiptMailMessage = {
    to: recipient,
    subject: `${INTERNAL_RECEIPT_LABEL} ${receipt.transactionCode} (${receipt.copyKind})`,
    text: receiptMailText(receipt),
  };
  return dispatchDelivery(() => (mailer ?? sendMail)(message));
}

function sendReceiptToPrinter(
  receipt: ReceiptDto,
  printer: ReceiptPrintDispatcher | undefined,
): Promise<void> {
  if (printer === undefined) return Promise.resolve();
  return dispatchDelivery(() => printer(receipt));
}

async function dispatchChannel(
  input: ReceiptDeliveryInput,
  receipt: ReceiptDto,
  deps: ReceiptServiceDeps | undefined,
): Promise<{ status: "DELIVERED" | "READY_TO_PRINT"; recipient: string | null }> {
  if (input.channel === "EMAIL") {
    await sendReceiptEmail(input.recipient, receipt, deps?.mailer);
    return { status: "DELIVERED", recipient: input.recipient };
  }
  await sendReceiptToPrinter(receipt, deps?.printer);
  return { status: "READY_TO_PRINT", recipient: null };
}

async function releaseFailedReceiptDelivery(receiptId: number, claimId: string) {
  let lastError: unknown;
  for (const delayMs of RECEIPT_CLAIM_RELEASE_DELAYS_MS) { // NOSONAR Sequential retries must settle before the next attempt.
    if (delayMs > 0) await delay(delayMs);
    try {
      await transaction((tx) =>
        releaseOriginalReceiptDeliveryClaim(tx, receiptId, claimId),
      );
      return;
    } catch (error) {
      lastError = error;
    }
  }
  deliveryLogger ??= createLogger(resolveLogLevel());
  deliveryLogger.warn(
    { err: lastError, receiptId, claimId },
    "Could not release original receipt claim after dispatch failed.",
  );
}

/**
 * Deliver an existing receipt over email or to the print dispatcher. Original
 * delivery claims the receipt before external dispatch. Pending originals
 * block default delivery until the claim is finalized or released.
 */
export async function deliverReceipt(
  token: string,
  transactionId: number,
  input: ReceiptDeliveryInput,
  deps?: ReceiptServiceDeps,
): Promise<ReceiptDeliveryResultDto> {
  const delivery = await transaction(async (tx) => {
    const actor = await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
    const persisted = await findPersistedReceipt(tx, transactionId);
    if (persisted === null) throw receiptNotFound();
    let claimId: string | null = null;
    if (input.copyKind !== "COPY" && persisted.originalDeliveryState !== "DELIVERED") {
      claimId = randomUUID();
      if (
        persisted.originalDeliveryState === "PENDING" ||
        !(await claimOriginalReceiptDelivery(tx, persisted.id, claimId))
      ) {
        throw new ApiError(
          409,
          PAYMENT_ERROR_CODES.RECEIPT_DELIVERY_PENDING,
          "The original receipt delivery is in progress or awaiting confirmation.",
        );
      }
    }
    const copyKind: ReceiptCopyKind = claimId === null ? "COPY" : "ORIGINAL";
    return {
      actorId: actor.id,
      receiptId: persisted.id,
      amount: persisted.transaction.amount,
      claimId,
      receipt: await renderPersistedReceipt(tx, persisted, copyKind),
    };
  }, "RepeatableRead");
  const { receipt, actorId, receiptId, amount, claimId } = delivery;
  let dispatched: { status: "DELIVERED" | "READY_TO_PRINT"; recipient: string | null };
  try {
    dispatched = await dispatchChannel(input, receipt, deps);
  } catch (error) {
    if (claimId !== null) {
      await releaseFailedReceiptDelivery(receiptId, claimId);
    }
    throw error;
  }
  await transaction(async (tx) => {
    if (claimId !== null) {
      await audit(
        tx,
        buildReceiptDeliveredAudit({
          receiptId,
          transactionId,
          employeeId: actorId,
          amount,
        }),
      );
      await markOriginalReceiptDelivered(tx, receiptId, claimId);
      return;
    }
    await audit(
      tx,
      buildReceiptReprintedAudit({
        receiptId,
        transactionId,
        employeeId: actorId,
        amount,
      }),
    );
  });
  const deliveredAt = (deps?.now?.() ?? new Date()).toISOString();
  return {
    receiptId: receipt.receiptId,
    transactionId: receipt.transactionId,
    channel: input.channel,
    status: dispatched.status,
    recipient: dispatched.recipient,
    deliveredAt,
    retryable: false,
    receipt,
  };
}
