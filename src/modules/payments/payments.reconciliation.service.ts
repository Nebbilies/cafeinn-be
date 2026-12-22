import { ApiError } from "../../common/api-error.ts";
import { pageResult } from "../../common/pagination.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize, authorizeAnyOf } from "../auth/auth.service.ts";
import {
  PAYMENTS_RECONCILIATION_READ_PERMISSIONS,
  PAYMENTS_RECONCILE_PERMISSION,
} from "./payments.constants.ts";
import { acquirePaymentLocks } from "./payments.locks.ts";
import {
  countTransactionAllocations,
  findEventSurchargeOrderIds,
  findOrderPaymentSources,
  findReconciliationPage,
  findRoomRentalChargeOrderIds,
  resolveReconciliationTransactionRow,
  type ReconciliationItemRow,
  type ReconciliationResolutionRow,
} from "./payments.repository.ts";
import {
  paymentAllocationSourceKey,
  type CashAllocationInput,
  type PaymentSourcesDto,
  type ReconcilePaymentInput,
  type ReconciliationItemDto,
  type ReconciliationListDto,
  type ReconciliationQuery,
  type ReconciliationResolutionDto,
} from "./payments.schema.ts";
import {
  allocationRentalIds,
  buildDueBySource,
  normalizeAllocation,
  settleOrdersAndAudit,
  validateAllocationsAgainstDue,
} from "./payments.settlement.ts";
import { summarizePaymentSources } from "./payments.summary.ts";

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
  method: "CASH" | "BANK_TRANSFER",
): number {
  if (method === "CASH" && existingShiftId !== null) return existingShiftId;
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
  const surchargeRows = await findEventSurchargeOrderIds(tx, surchargeIds);
  const rentalRows = await findRoomRentalChargeOrderIds(
    tx,
    allocationRentalIds(allocations),
  );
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

/** Read every target order and reject cancelled or already paid ones. */
async function loadReconciliationSummaries(
  tx: Transaction,
  orderIds: readonly number[],
): Promise<Map<number, PaymentSourcesDto>> {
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
    if (record.order.status === "PAID") {
      throw new ApiError(409, "ORDER_ALREADY_PAID");
    }
    summaries.set(orderId, summarizePaymentSources(record));
  }
  return summaries;
}

/**
 * Resolve one `RECONCILIATION_REQUIRED` collection case exactly once by
 * attaching the transaction to its payable sources. Locks follow the shared
 * payment order (open shift, payment transaction, ascending allocated room
 * rentals, ascending target orders), and the status transition, allocations,
 * target order `PAID` updates, and `PAYMENT_CONFIRMED` audit commit in one
 * transaction. A cancelled or already paid target order is rejected.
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
      lockedTransaction.method,
    );
    const ownersBySource = await resolveAllocationOwners(tx, input.allocations);
    const orderIds = [...new Set(ownersBySource.values())].toSorted(
      (left, right) => left - right,
    );
    await acquirePaymentLocks(tx, {
      requireShift: false,
      roomRentalIds: allocationRentalIds(input.allocations),
      orderIds,
    });
    const summaries = await loadReconciliationSummaries(tx, orderIds);
    const dueBySource = buildReconciliationDueBySource(summaries);
    const requestedBySource = validateAllocationsAgainstDue({
      amount: lockedTransaction.amount,
      allocations: input.allocations,
      dueBySource,
      amountLabel: "transaction",
      distinctSources: true,
    });
    const row = await resolveReconciliationTransactionRow(tx, {
      transactionId,
      receivedInShiftId: shiftId,
      reconciliationNote: input.reconciliationNote,
      allocations: input.allocations.map(normalizeAllocation),
    });
    const fullyPaidOrderIds = fullyPaidTargetOrderIds(
      orderIds,
      summaries,
      dueBySource,
      requestedBySource,
    );
    await settleOrdersAndAudit(tx, {
      transactionId: row.id,
      employeeId: actor.id,
      fullyPaidOrderIds,
    });
    return presentReconciliationResolution(row, fullyPaidOrderIds);
  });
}
