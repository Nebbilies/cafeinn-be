import { z } from "zod";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { pageResult } from "../../common/pagination.ts";
import { hashFingerprint } from "../../common/utils/fingerprint.ts";
import { isUniqueConflict } from "../../common/utils/prisma-errors.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize, authorizeAnyOf } from "../auth/auth.service.ts";
import { formatOrderCode } from "../orders/orders.public.ts";
import {
  findRefundRequestAllocationId,
  getAllocationRefundBalance,
  getAllocationRefundBalances,
  lockAllocationForRefund,
  lockRefundRequestRow,
  resolveOriginalOrderId,
  resolveSourceKind,
  type RefundBalanceBreakdown,
} from "../payments/payments.public.ts";
import {
  REFUNDS_APPROVE_PERMISSION,
  REFUNDS_READ_PERMISSIONS,
  REFUNDS_REQUEST_PERMISSION,
  REFUND_REQUEST_ENTITY_TYPE,
} from "./refunds.constants.ts";
import {
  createRefundRequest,
  findActiveOrderRefundReturnedItems,
  findOrderItemsByIds,
  findOrderSettlement,
  findRefundRequestByRequestKey,
  findRefundRequestDetailById,
  findRefundRequestsPage,
  recordRefundDecision,
  type CreatedRefundSummaryRow,
  type OrderItemState,
  type RefundRequestDetailRow,
} from "./refunds.repository.ts";
import {
  returnedItemDto,
  type CreateRefundRequestInput,
  type CreateRefundRequestOutput,
  type CreatedRefundSummaryDto,
  type RefundDecisionInput,
  type RefundListQuery,
  type RefundRequestDto,
  type RefundRequestListOutput,
  type ReturnedItem,
} from "./refunds.schema.ts";

const storedReturnedItemsSchema = z.array(returnedItemDto);
const settlementItemsSchema = z.object({ paidItems: storedReturnedItemsSchema });

function normalizeReturnedItems(
  items: readonly ReturnedItem[] | undefined,
): ReturnedItem[] | null {
  if (items === undefined) return null;
  return [...items].toSorted(
    (left, right) => left.orderItemId - right.orderItemId,
  );
}

export function parseStoredReturnedItems(value: unknown): ReturnedItem[] | null {
  if (value === null || value === undefined) return null;
  const parsed = storedReturnedItemsSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function refundRequestFingerprint(
  allocationId: number,
  amount: number,
  reason: string,
  returnedItems: ReturnedItem[] | null,
): string {
  return hashFingerprint({
    source: "MANUAL_REFUND_REQUEST",
    allocationId,
    amount,
    reason,
    returnedItems,
  });
}

export function presentCreatedRefundSummary(
  row: CreatedRefundSummaryRow,
): CreatedRefundSummaryDto {
  return {
    id: row.id,
    allocationId: row.allocationId,
    amount: row.amount,
    reason: row.reason,
    status: row.status,
    requestedById: row.requestedById,
    returnedItems: parseStoredReturnedItems(row.returnedItems),
    createdAt: row.createdAt.toISOString(),
  };
}

export function presentRefundRequest(
  row: RefundRequestDetailRow,
  balance: RefundBalanceBreakdown,
): RefundRequestDto {
  const originalOrderId = resolveOriginalOrderId(row.allocation);
  return {
    id: row.id,
    allocationId: row.allocationId,
    amount: row.amount,
    reason: row.reason,
    status: row.status,
    returnedItems: parseStoredReturnedItems(row.returnedItems),
    targetSource: {
      kind: resolveSourceKind(row.allocation),
      orderId: originalOrderId,
      orderCode: originalOrderId === null ? null : formatOrderCode(originalOrderId),
      eventSurchargeId: row.allocation.eventSurchargeId,
      roomRentalId: row.allocation.roomRentalId,
    },
    originalCollection: {
      transactionId: row.allocation.transaction.id,
      method: row.allocation.transaction.method,
      kind: row.allocation.transaction.kind,
      status: row.allocation.transaction.status,
      transactionAmount: row.allocation.transaction.amount,
      allocationAmount: row.allocation.amount,
      bankReference: row.allocation.transaction.bankReference,
      collectedAt: row.allocation.transaction.createdAt.toISOString(),
    },
    balance: {
      allocationAmount: balance.allocationAmount,
      completedRefundAmount: balance.completedRefundAmount,
      reservedRefundAmount: balance.reservedRefundAmount,
      refundableAmount: balance.refundableAmount,
    },
    requestedBy: row.requestedBy,
    reviewer: row.reviewer,
    approvalBasis: row.approvalBasis,
    approvedAt: row.approvedAt?.toISOString() ?? null,
    refundTransactionId: row.refundTransactionId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

/**
 * Sum returned item quantities already claimed by completed or active
 * (`PENDING_APPROVAL`, `APPROVED`, `FAILED`) refund requests across every
 * `ORDER_ITEMS` allocation of one order. Callers hold the order lock.
 */
async function sumClaimedReturnedQuantities(
  tx: Transaction,
  orderId: number,
): Promise<Map<number, number>> {
  const rawPayloads = await findActiveOrderRefundReturnedItems(tx, orderId);
  const claimed = new Map<number, number>();
  for (const raw of rawPayloads) {
    const items = parseStoredReturnedItems(raw);
    if (items === null) continue;
    for (const item of items) {
      claimed.set(
        item.orderItemId,
        (claimed.get(item.orderItemId) ?? 0) + item.quantity,
      );
    }
  }
  return claimed;
}

/** Use settled sale evidence and account for claims while the order is locked. */
export async function readRemainingReturnQuantities(
  tx: Transaction,
  orderId: number,
  items: readonly Pick<OrderItemState, "id" | "quantity" | "cancelledQuantity">[],
): Promise<Map<number, number>> {
  const settlement = await findOrderSettlement(tx, orderId);
  const evidence = settlementItemsSchema.safeParse(settlement?.details);
  const sold = evidence.success
    ? new Map(evidence.data.paidItems.map((item) => [item.orderItemId, item.quantity]))
    : null;
  const claimed = await sumClaimedReturnedQuantities(tx, orderId);

  return new Map(items.map((item) => {
    // Older orders may have no settled snapshot. Use their uncancelled units as a conservative cap.
    const limit = sold === null ? item.quantity - item.cancelledQuantity : (sold.get(item.id) ?? 0);
    return [item.id, Math.max(0, limit - (claimed.get(item.id) ?? 0))];
  }));
}

async function validateReturnedItemsForAllocation(
  tx: Transaction,
  balance: RefundBalanceBreakdown,
  returnedItems: ReturnedItem[] | null,
): Promise<void> {
  if (returnedItems === null || returnedItems.length === 0) return;
  if (balance.sourceKind !== "ORDER_ITEMS" || balance.originalOrderId === null) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      "returnedItems are only valid for ORDER_ITEMS allocations.",
    );
  }
  const orderItems = await findOrderItemsByIds(
    tx,
    balance.originalOrderId,
    returnedItems.map((item) => item.orderItemId),
  );
  const remainingQuantities = await readRemainingReturnQuantities(
    tx,
    balance.originalOrderId,
    orderItems,
  );
  for (const returnedItem of returnedItems) {
    if (returnedItem.quantity > (remainingQuantities.get(returnedItem.orderItemId) ?? 0)) {
      throw new ApiError(
        400,
        "INVALID_INPUT",
        "Each returned item must belong to the allocation's order and fit its remaining returnable quantity.",
      );
    }
  }
}

async function replayRefundRequest(
  tx: Transaction,
  existing: RefundRequestDetailRow,
  allocationId: number,
  fingerprint: string,
): Promise<CreateRefundRequestOutput> {
  if (
    existing.requestFingerprint !== fingerprint ||
    existing.allocationId !== allocationId
  ) {
    throw new ApiError(
      409,
      "REFUND_REQUEST_CONFLICT",
      "requestKey is already bound to a different refund request.",
    );
  }
  const balance = await getAllocationRefundBalance(tx, existing.allocationId);
  if (balance === null) {
    throw new ApiError(404, "PAYMENT_ALLOCATION_NOT_FOUND");
  }
  return { ...presentRefundRequest(existing, balance), replayed: true };
}

async function tryReplayRefundRequest(
  tx: Transaction,
  requestKey: string | undefined,
  allocationId: number,
  fingerprint: string,
): Promise<CreateRefundRequestOutput | null> {
  if (requestKey === undefined) return null;
  const existing = await findRefundRequestByRequestKey(tx, requestKey);
  if (existing === null) return null;
  return replayRefundRequest(tx, existing, allocationId, fingerprint);
}

/**
 * Create a `PENDING_APPROVAL` refund request against a `SUCCEEDED` `COLLECTION`
 * allocation, atomically reserving the requested amount inside the shared lock
 * order (`transaction -> rental -> order -> allocation`). Supports idempotent
 * replay via `requestKey`.
 */
export function createManualRefundRequest(
  token: string,
  input: CreateRefundRequestInput,
): Promise<CreateRefundRequestOutput> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, REFUNDS_REQUEST_PERMISSION);
    const returnedItems = normalizeReturnedItems(input.returnedItems);
    const fingerprint = refundRequestFingerprint(
      input.allocationId,
      input.amount,
      input.reason,
      returnedItems,
    );
    const earlyReplay = await tryReplayRefundRequest(
      tx,
      input.requestKey,
      input.allocationId,
      fingerprint,
    );
    if (earlyReplay !== null) return earlyReplay;
    const locked = await lockAllocationForRefund(tx, {
      allocationId: input.allocationId,
      requireShift: false,
      lockOwners: true,
    });
    if (locked === null) {
      throw new ApiError(404, "PAYMENT_ALLOCATION_NOT_FOUND");
    }
    const lockedReplay = await tryReplayRefundRequest(
      tx,
      input.requestKey,
      input.allocationId,
      fingerprint,
    );
    if (lockedReplay !== null) return lockedReplay;
    if (!locked.balance.isRefundableCollection) {
      throw new ApiError(
        409,
        "TRANSACTION_NOT_CONFIRMED",
        "Refund requests require a succeeded collection allocation.",
      );
    }
    await validateReturnedItemsForAllocation(tx, locked.balance, returnedItems);
    if (input.amount > locked.balance.refundableAmount) {
      throw new ApiError(
        409,
        "REFUND_EXCEEDS_BALANCE",
        "Requested refund amount exceeds the allocation's refundable balance.",
      );
    }
    let created: RefundRequestDetailRow;
    try {
      created = await createRefundRequest(tx, {
        allocationId: input.allocationId,
        amount: input.amount,
        reason: input.reason,
        requestedById: actor.id,
        requestKey: input.requestKey,
        requestFingerprint: fingerprint,
        returnedItems,
      });
    } catch (error) {
      if (!isUniqueConflict(error) || input.requestKey === undefined) throw error;
      const existing = await findRefundRequestByRequestKey(tx, input.requestKey);
      if (existing === null) {
        throw new ApiError(
          409,
          "REFUND_REQUEST_CONFLICT",
          "requestKey is already bound to a different refund request.",
        );
      }
      return replayRefundRequest(tx, existing, input.allocationId, fingerprint);
    }
    await audit(tx, {
      action: "REFUND_REQUESTED",
      entityType: REFUND_REQUEST_ENTITY_TYPE,
      entityKey: { id: created.id },
      employeeId: actor.id,
      details: {
        refundRequestId: created.id,
        allocationId: created.allocationId,
        transactionId: locked.balance.transactionId,
        sourceKind: locked.balance.sourceKind,
        amount: created.amount,
        reason: created.reason,
        requestedById: actor.id,
        returnedItems,
        status: "PENDING_APPROVAL",
        source: "MANUAL",
      },
    });
    const updatedBalance = await getAllocationRefundBalance(
      tx,
      created.allocationId,
    );
    if (updatedBalance === null) {
      throw new ApiError(404, "PAYMENT_ALLOCATION_NOT_FOUND");
    }
    return { ...presentRefundRequest(created, updatedBalance), replayed: false };
  });
}

/**
 * List refund requests and their approver evidence inside one `RepeatableRead`
 * snapshot so counts, rows, and balances agree.
 */
export async function listRefundRequests(
  token: string,
  query: RefundListQuery,
): Promise<RefundRequestListOutput> {
  await transaction((tx) =>
    authorizeAnyOf(tx, token, REFUNDS_READ_PERMISSIONS),
  );
  return transaction(async (tx) => {
    const { rows, count } = await findRefundRequestsPage(tx, query);
    const balances = await getAllocationRefundBalances(
      tx,
      rows.map((row) => row.allocationId),
    );
    const items = rows.map((row) => {
      const balance = balances.get(row.allocationId);
      if (balance === undefined) {
        throw new ApiError(404, "PAYMENT_ALLOCATION_NOT_FOUND");
      }
      return presentRefundRequest(row, balance);
    });
    return pageResult(items, query, count);
  }, "RepeatableRead");
}

/** Read one refund request with its full approver evidence snapshot. */
export async function readRefundRequest(
  token: string,
  id: number,
): Promise<RefundRequestDto> {
  await transaction((tx) =>
    authorizeAnyOf(tx, token, REFUNDS_READ_PERMISSIONS),
  );
  return transaction(async (tx) => {
    const row = await findRefundRequestDetailById(tx, id);
    if (row === null) throw new ApiError(404, "REFUND_REQUEST_NOT_FOUND");
    const balance = await getAllocationRefundBalance(tx, row.allocationId);
    if (balance === null) {
      throw new ApiError(404, "PAYMENT_ALLOCATION_NOT_FOUND");
    }
    return presentRefundRequest(row, balance);
  }, "RepeatableRead");
}

function decideRefundRequest(
  token: string,
  id: number,
  input: RefundDecisionInput,
  decision: "APPROVED" | "REJECTED",
): Promise<RefundRequestDto> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, REFUNDS_APPROVE_PERMISSION);
    const allocationId = await findRefundRequestAllocationId(tx, id);
    if (allocationId === null) {
      throw new ApiError(404, "REFUND_REQUEST_NOT_FOUND");
    }
    const locked = await lockAllocationForRefund(tx, {
      allocationId,
      requireShift: false,
      lockOwners: true,
    });
    if (locked === null) {
      throw new ApiError(404, "PAYMENT_ALLOCATION_NOT_FOUND");
    }
    const request = await lockRefundRequestRow(tx, id);
    if (request === null) {
      throw new ApiError(404, "REFUND_REQUEST_NOT_FOUND");
    }
    const canApprove = decision === "APPROVED" && request.status === "PENDING_APPROVAL";
    const canReject =
      decision === "REJECTED" &&
      (request.status === "PENDING_APPROVAL" || request.status === "FAILED");
    if (!canApprove && !canReject) {
      throw new ApiError(
        409,
        "REFUND_DECISION_FINAL",
        "Refund request decision is final and cannot be changed.",
      );
    }
    if (decision === "APPROVED" && !locked.balance.isRefundableCollection) {
      throw new ApiError(
        409,
        "TRANSACTION_NOT_CONFIRMED",
        "Refund requests require a succeeded collection allocation.",
      );
    }
    const approvedAt = new Date();
    const updated = await recordRefundDecision(tx, id, {
      status: decision,
      reviewerId: actor.id,
      approvalBasis: input.approvalBasis,
      approvedAt,
    });
    await audit(tx, {
      action: decision === "APPROVED" ? "REFUND_APPROVED" : "REFUND_REJECTED",
      entityType: REFUND_REQUEST_ENTITY_TYPE,
      entityKey: { id },
      employeeId: actor.id,
      details: {
        refundRequestId: id,
        allocationId: request.allocationId,
        amount: request.amount,
        before: { status: request.status },
        after: { status: decision },
        reviewerId: actor.id,
        approvalBasis: input.approvalBasis,
        approvedAt: approvedAt.toISOString(),
        ...(decision === "REJECTED" ? { releasedAmount: request.amount } : {}),
      },
    });
    const updatedBalance = await getAllocationRefundBalance(
      tx,
      request.allocationId,
    );
    if (updatedBalance === null) {
      throw new ApiError(404, "PAYMENT_ALLOCATION_NOT_FOUND");
    }
    return presentRefundRequest(updated, updatedBalance);
  });
}

/** Approve a `PENDING_APPROVAL` refund request with a recorded reviewer and basis. */
export function approveRefundRequest(
  token: string,
  id: number,
  input: RefundDecisionInput,
): Promise<RefundRequestDto> {
  return decideRefundRequest(token, id, input, "APPROVED");
}

/**
 * Reject a `PENDING_APPROVAL` or `FAILED` refund request with a recorded
 * reviewer and basis, immediately releasing its reserved amount.
 */
export function rejectRefundRequest(
  token: string,
  id: number,
  input: RefundDecisionInput,
): Promise<RefundRequestDto> {
  return decideRefundRequest(token, id, input, "REJECTED");
}
