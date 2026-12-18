import { z } from "zod";
import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { pageResult } from "../../common/pagination.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  CASHIER_SHIFT_ENTITY_TYPE,
  SHIFTS_MANAGE_PERMISSION,
  SHIFTS_REPORT_PERMISSION,
} from "./constants/shifts.constants.ts";
import { findDrawerMovements } from "./shifts.cash.repository.ts";
import { openingBalanceFor, readShiftCash, type ShiftCash } from "./shifts.expected-cash.ts";
import {
  acceptedHandoverDto,
  pendingHandoverDto,
  preservedAcceptance,
  preservedHandoverDto,
} from "./shifts.handover.presenter.ts";
import {
  findPendingHandover,
  findShiftAudit,
} from "./shifts.handover.repository.ts";
import {
  closedShiftSummaryDto,
  currentShiftDto,
  drawerMovementDto,
  shiftCloseDto,
  shiftDetailDto,
  shiftDto,
  shiftHistoryRowDto,
} from "./shifts.presenter.ts";
import {
  createCashierShift,
  createShiftCashMovement,
  findLatestClosedShift,
  findOpenShift,
  findShiftById,
  findShiftCashMovementByRequestId,
  findShiftPage,
  findShiftReport,
  lockShiftRow,
  markShiftClosed,
  type ShiftRecord,
  type ShiftReportRecord,
} from "./shifts.repository.ts";
import {
  recordedCashBreakdown,
  shiftClosedDetails,
  type CloseShiftInput,
  type HandoverPreviewDto,
  type OpenShiftInput,
  type PendingHandoverDto,
  type ShiftCashMovementInput,
  type ShiftClosedDetailsDto,
  type ShiftHistoryQuery,
} from "./shifts.schema.ts";
import { ShiftPreviewChanged, shiftRevision } from "./shifts.preview.ts";
import { acquireShiftWriteLock } from "./shifts.write-lock.ts";

/**
 * Open the single cashier shift. The drawer starts from the previous closed
 * shift's counted cash plus a non-negative adjustment, or from zero plus the
 * adjustment on the first shift ever. Prior orders and collections stay on
 * their original shift: opening copies nothing and moves no money.
 */
export function openShift(token: string, input: OpenShiftInput) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, SHIFTS_MANAGE_PERMISSION);
    await acquireShiftWriteLock(tx);
    if (await findOpenShift(tx)) {
      throw new ApiError(409, "SHIFT_ALREADY_OPEN");
    }
    const preview = await openingPreview(tx, null);
    if (input.revision !== preview.revision) {
      throw new ShiftPreviewChanged({ operation: "OPEN", preview });
    }
    const previousShiftId = preview.previousClosedShift?.id ?? null;
    const row = await createCashierShift(tx, {
      employeeId: actor.id,
      previousShiftId,
      openedAt: new Date(),
      openingCashAdjustment: input.openingCashAdjustment,
    });
    const openingBalance = preview.previousCountedCash + input.openingCashAdjustment;
    await audit(tx, {
      employeeId: actor.id,
      action: "SHIFT_OPENED",
      entityType: CASHIER_SHIFT_ENTITY_TYPE,
      entityKey: { id: row.id },
      details: {
        openingBalance,
        openingCashAdjustment: input.openingCashAdjustment,
        acceptedHandover: acceptedHandoverDto(
          preview.pendingHandover, preview.preservedHandover, previousShiftId, row.id,
        ),
      },
    });
    return shiftDto(row, openingBalance);
  });
}

/**
 * Record a valid non-sales drawer movement (`thu chi hợp lệ`) against the open
 * shift. The sentinel serializes movements and closes. The original movement
 * remains replayable after close so a lost response cannot affect the next shift.
 */
export function recordShiftCashMovement(
  token: string,
  input: ShiftCashMovementInput,
) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, SHIFTS_MANAGE_PERMISSION);
    await acquireShiftWriteLock(tx);
    const existing = await findShiftCashMovementByRequestId(tx, input.requestId);
    if (existing) {
      if (
        existing.shiftId !== input.shiftId
        || existing.employeeId !== actor.id
        || existing.kind !== input.kind
        || existing.amount !== input.amount
        || existing.reason !== input.reason
      ) throw new ApiError(409, "SHIFT_REQUEST_CONFLICT");
      return drawerMovementDto(existing);
    }
    const shift = await findOpenShift(tx);
    if (!shift) throw new ApiError(409, "SHIFT_NOT_OPEN");
    if (shift.id !== input.shiftId) throw new ApiError(409, "SHIFT_TARGET_CHANGED");
    const movement = await createShiftCashMovement(tx, {
      shiftId: shift.id,
      requestId: input.requestId,
      kind: input.kind,
      amount: input.amount,
      reason: input.reason,
      employeeId: actor.id,
    });
    await audit(tx, {
      employeeId: actor.id,
      action: "SHIFT_CASH_MOVEMENT_RECORDED",
      entityType: CASHIER_SHIFT_ENTITY_TYPE,
      entityKey: { id: shift.id },
      details: { kind: input.kind, amount: input.amount, reason: input.reason },
    });
    return drawerMovementDto(movement);
  });
}

/**
 * Read the open shift with live expected cash, cash/bank-transfer/drawer
 * breakdowns, and pending handover work. A `RepeatableRead` snapshot keeps the
 * movement totals and the handover list consistent with each other.
 */
export function readCurrentShift(token: string) {
  return transaction(async (tx) => {
    await authorize(tx, token, SHIFTS_MANAGE_PERMISSION);
    const shift = await findOpenShift(tx);
    if (!shift) throw new ApiError(409, "SHIFT_NOT_OPEN");
    return (await closingPreview(tx, shift)).preview;
  }, "RepeatableRead");
}

async function closingPreview(tx: Transaction, shift: ShiftRecord) {
  const cash = await readShiftCash(tx, shift);
  const pending = pendingHandoverDto(await findPendingHandover(tx));
  return { cash, preview: currentShiftDto(shift, cash, pending) };
}

async function openingPreview(
  tx: Transaction,
  open: ShiftRecord | null,
): Promise<HandoverPreviewDto> {
  const previous = await findLatestClosedShift(tx);
  const previousReconciliation = previous === null ? null : await readReconciliation(tx, previous);
  const pending = pendingHandoverDto(await findPendingHandover(tx));
  const openingAudit = open === null ? null : await findShiftAudit(tx, open.id, "SHIFT_OPENED");
  const previousCountedCash = previous?.countedCash ?? 0;
  return {
    revision: open === null ? shiftRevision("OPEN", {
      previousShiftId: previous?.id ?? null, previousCountedCash, pending,
    }) : null,
    shiftOpen: open !== null,
    currentShift: open === null ? null : shiftDto(open, await openingBalanceFor(tx, open)),
    previousClosedShift: previous === null ? null : closedShiftSummaryDto(previous),
    previousCountedCash,
    previousReconciliation,
    acceptedHandover: preservedAcceptance(openingAudit?.details),
    preservedHandover: previousReconciliation?.handover ?? null,
    pendingHandover: pending,
  };
}

/** Sales staff can recover the last close and the current handover from one snapshot. */
export function readHandoverPreview(token: string) {
  return transaction(async (tx) => {
    await authorize(tx, token, SHIFTS_MANAGE_PERMISSION);
    return openingPreview(tx, await findOpenShift(tx));
  }, "RepeatableRead");
}

/** Blank or omitted explanations are stored as null; anything else is trimmed. */
function normalizedShiftExplanation(value: string | undefined) {
  const trimmed = value?.trim() ?? "";
  return trimmed.length === 0 ? null : trimmed;
}

const legacyExpectedCash = z.object({ expectedCash: z.int() });

function recordedExpectedCash(details: unknown): number | null {
  const parsed = legacyExpectedCash.safeParse(details);
  return parsed.success ? parsed.data.expectedCash : null;
}

/**
 * The reconciliation a close preserved, plus the recorded expected cash and
 * handover summary whenever the audit carries them. Full snapshot validation
 * stays required for close replay; report detail reads honor a legacy
 * `expectedCash` independently and fall back to the frozen ledger otherwise.
 */
async function findShiftCloseEvidence(tx: Transaction, shiftId: number) {
  const auditRow = await findShiftAudit(tx, shiftId, "SHIFT_CLOSED");
  const details = auditRow?.details;
  const stored = shiftClosedDetails.safeParse(details);
  const breakdown = recordedCashBreakdown.safeParse(details);
  return {
    breakdown: breakdown.success ? breakdown.data : null,
    reconciliation: stored.success ? stored.data : null,
    expectedCash: stored.success
      ? stored.data.expectedCash
      : recordedExpectedCash(details),
    handover: preservedHandoverDto(details),
    closedByEmployee: auditRow?.employee ?? null,
  };
}

function shiftClosedDetailsPayload(
  shift: ShiftRecord,
  cash: ShiftCash,
  handover: PendingHandoverDto,
  countedCash: number,
  explanation: string | null,
  closedByEmployeeId: number,
): ShiftClosedDetailsDto {
  return {
    expectedCash: cash.expectedCash,
    countedCash,
    difference: countedCash - cash.expectedCash,
    openingBalance: cash.openingBalance,
    openingCashAdjustment: shift.openingCashAdjustment,
    cashCollections: cash.cashCollections,
    cashReconciliationRequired: cash.cashReconciliationRequired,
    cashRefunds: cash.cashRefunds,
    bankTransferCollections: cash.bankTransferCollections,
    bankTransferRefunds: cash.bankTransferRefunds,
    cashIn: cash.cashIn,
    cashOut: cash.cashOut,
    ownerEmployeeId: shift.employeeId,
    closedByEmployeeId,
    explanation,
    handover,
  };
}

/**
 * Repeated close on an already-closed shift. The payload is normalized the same
 * way as a first close, so an omitted and a blank explanation both replay the
 * stored result; any other value is a conflict. Nothing is written.
 */
async function replayShiftClose(
  tx: Transaction,
  shift: ShiftRecord,
  countedCash: number,
  explanation: string | null,
) {
  if (
    shift.countedCash !== countedCash ||
    (shift.explanation ?? null) !== explanation
  ) {
    throw new ApiError(409, "SHIFT_ALREADY_CLOSED");
  }
  const stored = await findShiftCloseEvidence(tx, shift.id);
  if (!stored.reconciliation) throw new ApiError(409, "SHIFT_ALREADY_CLOSED");
  return shiftCloseDto(shift, stored.reconciliation);
}

/**
 * First close of an open shift. Expected cash is recomputed from the live
 * ledger and drawer movements, the pending handover is captured without
 * touching any order, rental, refund, or transaction, and exactly one
 * `SHIFT_CLOSED` audit row shares the close instant with the shift row.
 */
async function writeShiftClose(
  tx: Transaction,
  shift: ShiftRecord,
  actorEmployeeId: number,
  input: CloseShiftInput,
  explanation: string | null,
) {
  const { countedCash } = input;
  const { cash, preview } = await closingPreview(tx, shift);
  if (input.revision !== preview.revision) {
    throw new ShiftPreviewChanged({ operation: "CLOSE", preview });
  }
  if (countedCash !== cash.expectedCash && explanation === null) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      "Explain the counted cash difference before closing.",
    );
  }
  const details = shiftClosedDetailsPayload(
    shift,
    cash,
    preview.pendingHandover,
    countedCash,
    explanation,
    actorEmployeeId,
  );
  const closedAt = new Date();
  const closed = await markShiftClosed(tx, shift.id, {
    closedAt,
    countedCash,
    explanation,
  });
  await audit(tx, {
    employeeId: actorEmployeeId,
    action: "SHIFT_CLOSED",
    entityType: CASHIER_SHIFT_ENTITY_TYPE,
    entityKey: { id: shift.id },
    createdAt: closedAt,
    details,
  });
  return shiftCloseDto(closed, details);
}

/**
 * Close a shift by identifier and record its cash reconciliation. The sentinel
 * and the shift row are locked first, so a racing close serializes instead of
 * closing twice. A failed close rolls back the whole transaction and leaves the
 * shift open. Closing never requires the next shift to be open first and moves
 * no money: collections after the close are refused by the open-shift seam
 * until a new shift opens.
 */
export function closeShift(token: string, shiftId: number, input: CloseShiftInput) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, SHIFTS_MANAGE_PERMISSION);
    await acquireShiftWriteLock(tx);
    await lockShiftRow(tx, shiftId);
    const shift = await findShiftById(tx, shiftId);
    if (shift === null) throw new ApiError(404, "SHIFT_NOT_FOUND");
    const explanation = normalizedShiftExplanation(input.explanation);
    if (shift.closedAt !== null) {
      return replayShiftClose(tx, shift, input.countedCash, explanation);
    }
    return writeShiftClose(tx, shift, actor.id, input, explanation);
  });
}

/**
 * Paginated cashier shift history for reporting staff. Authorization and the
 * session refresh complete before the read, then one `RepeatableRead`
 * transaction reads the count and the page rows from a single snapshot. Filters
 * and the allowlisted sort run in the data store before paging, and the ID
 * tie-breaker keeps consecutive pages stable. This grants no drawer control.
 */
export async function listShiftHistory(token: string, query: ShiftHistoryQuery) {
  await transaction((tx) => authorize(tx, token, SHIFTS_REPORT_PERMISSION));
  const { rows, count } = await transaction(
    (tx) => findShiftPage(tx, query),
    "RepeatableRead",
  );
  return pageResult(rows.map(shiftHistoryRowDto), query, count);
}

async function readReconciliation(tx: Transaction, row: ShiftReportRecord) {
  const evidence = row.closedAt === null ? null : await findShiftCloseEvidence(tx, row.id);
  const snapshot = evidence?.reconciliation;
  const cash = snapshot
    ? {
        ...snapshot,
        cashReconciliationRequired: snapshot.cashReconciliationRequired ?? { count: 0, total: 0 },
        movements: await findDrawerMovements(tx, row.id),
      }
    : await readShiftCash(tx, row, row.previousShift?.countedCash ?? 0);
  return shiftDetailDto(row, { ...cash, ...evidence?.breakdown }, {
    expectedCash: evidence?.expectedCash ?? cash.expectedCash,
    handover: evidence?.handover ?? null,
    closedByEmployee: evidence?.closedByEmployee ?? null,
    closedByEmployeeId: snapshot?.closedByEmployeeId ?? evidence?.closedByEmployee?.id ?? null,
    cashReconciliationRequired: row.closedAt === null
      ? cash.cashReconciliationRequired
      : evidence?.breakdown?.cashReconciliationRequired ?? null,
  });
}

export async function readShiftReportDetail(token: string, shiftId: number) {
  await transaction((tx) => authorize(tx, token, SHIFTS_REPORT_PERMISSION));
  return transaction(async (tx) => {
    const row = await findShiftReport(tx, shiftId);
    if (row === null) throw new ApiError(404, "SHIFT_NOT_FOUND");
    return readReconciliation(tx, row);
  }, "RepeatableRead");
}
