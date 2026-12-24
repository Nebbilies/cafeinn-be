import type { Transaction } from "../../database/transaction.ts";
import type { PaymentMethod } from "../../generated/prisma/enums.ts";
import type { PaidItemEvidence } from "./payments.audit.ts";
import {
  findConfirmedCollectionRowById,
  findOrderPaymentSources,
  findSettledItemsForOrders,
  listConfirmedCollectionRowsForOrder,
  sumConfirmedSourceCollectionTotals,
  type ConfirmedCollectionRow,
  type SourceCollectionTotals,
} from "./payments.repository.ts";
import { summarizePaymentSources } from "./payments.summary.ts";

export { REFUND_RESERVING_STATUSES } from "./payments.constants.ts";
export {
  createRefundTransactionForRequest,
  finalizePendingBankRefundTransaction,
  getAllocationRefundBalance,
  getAllocationRefundBalances,
  listOrderItemCollectionLockMeta,
  lockAllocationForRefund,
  lockOrderItemRefundBalances,
  resolveSourceKind,
  type CreateRefundTransactionInput,
  type CreateRefundTransactionResult,
  type FinalizePendingBankRefundInput,
  type FinalizePendingBankRefundResult,
  type LockAllocationForRefundInput,
  type LockedAllocationForRefund,
  type LockedOrderItemRefundBalances,
  type OrderItemCollectionLockMeta,
  type PaymentAllocationSourceKind,
  type RefundBalanceBreakdown,
  type RefundTransactionRow,
} from "./payments.refund-ledger.ts";
export {
  findRefundRequestAllocationId,
  lockRefundRequestRow,
  resolveOriginalOrderId,
  type LockedRefundRequest,
} from "./payments.refund-ledger.repository.ts";

export type ConfirmedCollectionAllocation = {
  id: number;
  amount: number;
  orderId: number | null;
  eventSurchargeId: number | null;
  roomRentalId: number | null;
};

export type ConfirmedCollectionRecord = {
  id: number;
  receivedInShiftId: number;
  method: PaymentMethod;
  amount: number;
  cashTendered: number | null;
  transferContent: string | null;
  bankReference: string | null;
  createdAt: Date;
  allocations: ConfirmedCollectionAllocation[];
};

function toConfirmedCollectionRecord(
  row: ConfirmedCollectionRow,
): ConfirmedCollectionRecord {
  if (row.receivedInShiftId === null) {
    throw new Error(
      `Confirmed collection transaction ${row.id} is missing receivedInShiftId.`,
    );
  }
  return {
    id: row.id,
    receivedInShiftId: row.receivedInShiftId,
    method: row.method,
    amount: row.amount,
    cashTendered: row.cashTendered,
    transferContent: row.transferContent,
    bankReference: row.bankReference,
    createdAt: row.createdAt,
    allocations: row.paymentAllocations,
  };
}

/**
 * Narrow read seam for receipt issuance and customer display: load one
 * `SUCCEEDED` `COLLECTION` transaction with its allocations.
 */
export async function findConfirmedCollectionById(
  tx: Transaction,
  transactionId: number,
): Promise<ConfirmedCollectionRecord | null> {
  const row = await findConfirmedCollectionRowById(tx, transactionId);
  return row === null ? null : toConfirmedCollectionRecord(row);
}

/**
 * Narrow read seam for receipt issuance and customer display: list every
 * `SUCCEEDED` `COLLECTION` transaction allocated to an order or its attached
 * event surcharges and room rentals, ordered oldest first.
 */
export async function listConfirmedCollectionsForOrder(
  tx: Transaction,
  orderId: number,
): Promise<ConfirmedCollectionRecord[]> {
  const rows = await listConfirmedCollectionRowsForOrder(tx, orderId);
  return rows.map(toConfirmedCollectionRecord);
}

export type { SourceCollectionTotals };

/**
 * Narrow read seam for charge adjustments: how much confirmed collection money
 * already covers each event surcharge and room rental, so a reduction can be
 * bounded by what the guest still owes.
 */
export function sumConfirmedSourceCollections(
  tx: Transaction,
  source: {
    eventSurchargeIds: readonly number[];
    roomRentalIds: readonly number[];
  },
): Promise<SourceCollectionTotals> {
  return sumConfirmedSourceCollectionTotals(tx, source);
}

/**
 * Check whether every payable source on one order (items, event surcharges,
 * and room rentals) has zero remaining due, without netting an over-collected
 * source against an uncollected one.
 */
export async function readOrderPaymentDueSummary(
  tx: Transaction,
  orderId: number,
): Promise<{
  totalDue: number;
  paidAmount: number;
  allSourcesSettled: boolean;
} | null> {
  const record = await findOrderPaymentSources(tx, orderId);
  if (record === null) return null;
  const summary = summarizePaymentSources(record);
  const allSourcesSettled =
    summary.sources.items.dueAmount === 0 &&
    summary.sources.eventSurcharges.every(
      (surcharge) => surcharge.dueAmount === 0,
    ) &&
    summary.sources.roomRentals.every((rental) => rental.dueAmount === 0);
  return {
    totalDue: summary.dueAmount,
    paidAmount: summary.collectedAmount,
    allSourcesSettled,
  };
}

/**
 * Surviving positive-quantity `OrderItem` lines of a settled order, matching
 * the `paidItems` evidence format consumed by collection-refund reports.
 */
export async function readSettledPaidItems(
  tx: Transaction,
  orderId: number,
): Promise<PaidItemEvidence[]> {
  const rows = await findSettledItemsForOrders(tx, [orderId]);
  return rows.flatMap((row) => {
    const quantity = row.quantity - row.cancelledQuantity;
    return quantity > 0 ? [{ orderItemId: row.id, quantity }] : [];
  });
}
