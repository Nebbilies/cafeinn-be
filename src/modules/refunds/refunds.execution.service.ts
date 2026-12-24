import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { hashFingerprint } from "../../common/utils/fingerprint.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize, authorizeAnyOf } from "../auth/auth.service.ts";
import {
  createRefundTransactionForRequest,
  finalizePendingBankRefundTransaction,
  getAllocationRefundBalance,
  lockRefundRequestRow,
  type RefundTransactionRow,
} from "../payments/payments.public.ts";
import {
  REFUNDS_APPROVE_PERMISSION,
  REFUNDS_EXECUTE_PERMISSIONS,
  REFUND_REQUEST_ENTITY_TYPE,
} from "./refunds.constants.ts";
import {
  findRefundRequestDetailById,
  findRefundRequestExecutionMeta,
  markRefundRequestStatus,
  type RefundRequestDetailRow,
} from "./refunds.repository.ts";
import {
  parseStoredReturnedItems,
  presentRefundRequest,
} from "./refunds.requests.service.ts";
import type {
  ExecuteRefundInput,
  ReconcileRefundInput,
  RefundExecutionOutput,
  RefundTransactionDto,
} from "./refunds.schema.ts";

function completionTimestamp(
  now: Date,
  transactionCreatedAt: Date,
  requestCreatedAt: Date,
): Date {
  const later = transactionCreatedAt > requestCreatedAt ? transactionCreatedAt : requestCreatedAt; // NOSONAR: keep ternary so Math.max does not coerce Dates to numbers.
  return now > later ? now : later; // NOSONAR: keep ternary so Math.max does not coerce Dates to numbers.
}

function presentRefundTransaction(row: RefundTransactionRow): RefundTransactionDto {
  if (row.kind !== "REFUND" || row.cashTendered !== null) {
    throw new ApiError(
      409,
      "PAYMENT_NOT_RECONCILABLE",
      "Linked payment transaction is not a valid refund.",
    );
  }
  return {
    id: row.id,
    receivedInShiftId: row.receivedInShiftId,
    kind: "REFUND",
    method: row.method,
    amount: row.amount,
    status: row.status,
    cashTendered: null,
    bankReference: row.bankReference,
    transferContent: row.transferContent,
    targetOrderId: row.targetOrderId,
    reconciliationNote: row.reconciliationNote,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function writeRefundCompletedAudit(
  tx: Transaction,
  input: {
    request: RefundRequestDetailRow;
    refundTransaction: RefundTransactionRow;
    actorEmployeeId: number;
  },
): Promise<void> {
  const completedAt = completionTimestamp(
    new Date(),
    input.refundTransaction.createdAt,
    input.request.createdAt,
  );
  const returnedItems = parseStoredReturnedItems(input.request.returnedItems) ?? [];
  await audit(tx, {
    action: "REFUND_COMPLETED",
    entityType: REFUND_REQUEST_ENTITY_TYPE,
    entityKey: { id: input.request.id },
    employeeId: input.actorEmployeeId,
    createdAt: completedAt,
    details: {
      transactionId: input.refundTransaction.id,
      amount: input.request.amount,
      returnedItems,
      revenueImpact: {
        kind: "DEDUCTION",
        key: `refund-request-${input.request.id}`,
      },
    },
  });
}

async function buildExecutionOutput(
  tx: Transaction,
  detail: RefundRequestDetailRow,
  refundTransaction: RefundTransactionRow,
  replayed: boolean,
): Promise<RefundExecutionOutput> {
  const balance = await getAllocationRefundBalance(tx, detail.allocationId);
  if (balance === null) {
    throw new ApiError(404, "PAYMENT_ALLOCATION_NOT_FOUND");
  }
  return {
    ...presentRefundRequest(detail, balance),
    refundTransaction: presentRefundTransaction(refundTransaction),
    replayed,
  };
}

/**
 * Execute an `APPROVED` refund request at most once inside an open cashier
 * shift using the original collection's payment method:
 * - `CASH` creates one `SUCCEEDED` `REFUND` transaction, marks the request
 *   `COMPLETED`, and emits `REFUND_COMPLETED` atomically so shift
 *   `expectedCash` reflects the payout immediately.
 * - `BANK_TRANSFER` creates one `PENDING` `REFUND` transaction while keeping
 *   the request `APPROVED` with its reservation intact until reconciled.
 *
 * Repeated calls on an already-executed (`APPROVED` with linked `PENDING`
 * transaction) or `COMPLETED` request replay idempotently without creating a
 * second `PaymentTransaction`.
 */
export function executeRefundRequest(
  token: string,
  id: number,
  input: ExecuteRefundInput,
): Promise<RefundExecutionOutput> {
  return transaction(async (tx) => {
    const actor = await authorizeAnyOf(tx, token, REFUNDS_EXECUTE_PERMISSIONS);
    const fingerprint = hashFingerprint({
      operation: "REFUND_EXECUTE",
      refundRequestId: id,
      transferContent: input.transferContent ?? null,
    });
    const { transaction: refundTx, created } = await createRefundTransactionForRequest(
      tx,
      {
        refundRequestId: id,
        transferContent: input.transferContent ?? null,
        requestKey: input.requestKey ?? null,
        requestFingerprint: input.requestKey === undefined ? null : fingerprint,
      },
    );
    let detail = await findRefundRequestDetailById(tx, id);
    if (detail === null) {
      throw new ApiError(404, "REFUND_REQUEST_NOT_FOUND");
    }
    if (!created) {
      if (detail.status !== "APPROVED" && detail.status !== "COMPLETED") {
        throw new ApiError(
          409,
          "REFUND_NOT_APPROVED",
          "Only approved refund requests can be executed.",
        );
      }
      return buildExecutionOutput(tx, detail, refundTx, true);
    }
    if (refundTx.method === "CASH") {
      detail = await markRefundRequestStatus(tx, id, "COMPLETED");
      await writeRefundCompletedAudit(tx, {
        request: detail,
        refundTransaction: refundTx,
        actorEmployeeId: actor.id,
      });
    }
    return buildExecutionOutput(tx, detail, refundTx, false);
  });
}

function finalizeOutcomeParams(
  transactionId: number,
  input: ReconcileRefundInput,
) {
  if (input.outcome === "SUCCEEDED") {
    return {
      transactionId,
      outcome: "SUCCEEDED" as const,
      bankReference: input.bankReference,
      reconciliationNote: input.reconciliationNote ?? null,
    };
  }
  return {
    transactionId,
    outcome: "RETURNED" as const,
    bankReference: input.bankReference ?? null,
    reconciliationNote: input.reason,
  };
}

/**
 * Reconcile a `PENDING` bank-transfer refund transaction (`refunds.approve`).
 * - Verified `SUCCEEDED` requires an open shift and a unique `bankReference`.
 *   It marks the transaction `SUCCEEDED`, completes the request, and emits
 *   `REFUND_COMPLETED` atomically.
 * - Definitive `FAILED` requires a reason, marks the transaction `RETURNED`,
 *   and sets the request `FAILED` while keeping the reservation intact until an
 *   approver explicitly rejects it via `POST /api/v1/refunds/:id/reject`.
 */
async function replayReconciledRefundRequest(
  tx: Transaction,
  id: number,
  lockedStatus: string,
  refundTx: RefundTransactionRow,
  outcome: ReconcileRefundInput["outcome"],
): Promise<RefundExecutionOutput> {
  if (outcome === "FAILED" && lockedStatus === "REJECTED") {
    throw new ApiError(
      409,
      "REFUND_DECISION_FINAL",
      "Refund request was already rejected after failure.",
    );
  }
  const expectedStatus = outcome === "SUCCEEDED" ? "COMPLETED" : "FAILED";
  if (lockedStatus !== expectedStatus) {
    throw new ApiError(
      409,
      "PAYMENT_NOT_RECONCILABLE",
      "Refund request state does not match its payment transaction.",
    );
  }
  const existingDetail = await findRefundRequestDetailById(tx, id);
  if (existingDetail === null) {
    throw new ApiError(404, "REFUND_REQUEST_NOT_FOUND");
  }
  return buildExecutionOutput(tx, existingDetail, refundTx, true);
}

async function auditRefundReconciliationOutcome(
  tx: Transaction,
  actorId: number,
  detail: RefundRequestDetailRow,
  refundTx: RefundTransactionRow,
  input: ReconcileRefundInput,
): Promise<void> {
  if (input.outcome === "SUCCEEDED") {
    await writeRefundCompletedAudit(tx, {
      request: detail,
      refundTransaction: refundTx,
      actorEmployeeId: actorId,
    });
    return;
  }
  await audit(tx, {
    action: "RECORD_UPDATED",
    entityType: REFUND_REQUEST_ENTITY_TYPE,
    entityKey: { id: detail.id },
    employeeId: actorId,
    details: {
      refundRequestId: detail.id,
      transactionId: refundTx.id,
      reason: input.reason,
      before: { status: "APPROVED" },
      after: { status: "FAILED" },
    },
  });
}

export function reconcileRefundRequest(
  token: string,
  id: number,
  input: ReconcileRefundInput,
): Promise<RefundExecutionOutput> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, REFUNDS_APPROVE_PERMISSION);
    const meta = await findRefundRequestExecutionMeta(tx, id);
    if (meta === null) {
      throw new ApiError(404, "REFUND_REQUEST_NOT_FOUND");
    }
    if (meta.refundTransactionId === null) {
      throw new ApiError(
        409,
        "PAYMENT_NOT_RECONCILABLE",
        "Refund request has no linked refund transaction to reconcile.",
      );
    }
    const { transaction: refundTx, finalized } =
      await finalizePendingBankRefundTransaction(
        tx,
        finalizeOutcomeParams(meta.refundTransactionId, input),
      );
    const lockedRequest = await lockRefundRequestRow(tx, id);
    if (lockedRequest === null) {
      throw new ApiError(404, "REFUND_REQUEST_NOT_FOUND");
    }
    if (lockedRequest.refundTransactionId !== meta.refundTransactionId) {
      throw new ApiError(
        409,
        "PAYMENT_NOT_RECONCILABLE",
        "Refund request payment link changed during reconciliation.",
      );
    }
    if (!finalized) {
      return replayReconciledRefundRequest(
        tx,
        id,
        lockedRequest.status,
        refundTx,
        input.outcome,
      );
    }
    if (lockedRequest.status !== "APPROVED") {
      throw new ApiError(
        409,
        "REFUND_NOT_APPROVED",
        "Only approved refund requests can be reconciled.",
      );
    }
    const targetStatus = input.outcome === "SUCCEEDED" ? "COMPLETED" : "FAILED";
    const detail = await markRefundRequestStatus(tx, id, targetStatus);
    await auditRefundReconciliationOutcome(tx, actor.id, detail, refundTx, input);
    return buildExecutionOutput(tx, detail, refundTx, false);
  });
}
