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
import { openingBalanceFor, readShiftCash, type ShiftCash } from "./shifts.expected-cash.ts";
import {
  pendingHandoverDto,
  preservedHandoverDto,
} from "./shifts.handover.presenter.ts";
import {
  findPendingHandover,
  findShiftClosedAuditDetails,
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
  findShiftPage,
  findShiftReport,
  lockShiftRow,
  markShiftClosed,
  type ShiftRecord,
} from "./shifts.repository.ts";
import {
  shiftClosedDetails,
  type CloseShiftInput,
  type OpenShiftInput,
  type PendingHandoverDto,
  type ShiftCashMovementInput,
  type ShiftClosedDetailsDto,
  type ShiftHistoryQuery,
} from "./shifts.schema.ts";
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
    const previous = await findLatestClosedShift(tx);
    const row = await createCashierShift(tx, {
      employeeId: actor.id,
      previousShiftId: previous?.id ?? null,
      openedAt: new Date(),
      openingCashAdjustment: input.openingCashAdjustment,
    });
    const openingBalance = (previous?.countedCash ?? 0) + input.openingCashAdjustment;
    await audit(tx, {
      employeeId: actor.id,
      action: "SHIFT_OPENED",
      entityType: CASHIER_SHIFT_ENTITY_TYPE,
      entityKey: { id: row.id },
      details: {
        openingBalance,
        openingCashAdjustment: input.openingCashAdjustment,
      },
    });
    return shiftDto(row, openingBalance);
  });
}

/**
 * Record a valid non-sales drawer movement (`thu chi hợp lệ`) against the open
 * shift. The sentinel and the shift row are locked first, so a movement can
 * never land on a shift that closes concurrently. The movement creates no sales
 * order or payment transaction; it only changes expected cash.
 */
export function recordShiftCashMovement(
  token: string,
  input: ShiftCashMovementInput,
) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, SHIFTS_MANAGE_PERMISSION);
    await acquireShiftWriteLock(tx);
    const shift = await findOpenShift(tx);
    if (!shift) throw new ApiError(409, "SHIFT_NOT_OPEN");
    const movement = await createShiftCashMovement(tx, {
      shiftId: shift.id,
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
    const cash = await readShiftCash(tx, shift);
    const pending = await findPendingHandover(tx);
    return currentShiftDto(shift, cash, pendingHandoverDto(pending));
  }, "RepeatableRead");
}

/**
 * Read-only pre-open handover preview. Shows the latest closed shift's counted
 * cash and preserved handover summary next to the live pending work, whether or
 * not a shift is currently open. Nothing is written.
 */
export function readHandoverPreview(token: string) {
  return transaction(async (tx) => {
    await authorize(tx, token, SHIFTS_MANAGE_PERMISSION);
    const openShift = await findOpenShift(tx);
    const closedShift = await findLatestClosedShift(tx);
    const pending = await findPendingHandover(tx);
    const closeAudit =
      closedShift === null
        ? null
        : await findShiftClosedAuditDetails(tx, closedShift.id);
    const currentShift =
      openShift === null
        ? null
        : shiftDto(openShift, await openingBalanceFor(tx, openShift));
    return {
      shiftOpen: openShift !== null,
      currentShift,
      previousClosedShift:
        closedShift === null ? null : closedShiftSummaryDto(closedShift),
      previousCountedCash: closedShift?.countedCash ?? 0,
      preservedHandover: preservedHandoverDto(closeAudit?.details),
      pendingHandover: pendingHandoverDto(pending),
    };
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
  const details = (await findShiftClosedAuditDetails(tx, shiftId))?.details;
  const stored = shiftClosedDetails.safeParse(details);
  return {
    reconciliation: stored.success ? stored.data : null,
    expectedCash: stored.success
      ? stored.data.expectedCash
      : recordedExpectedCash(details),
    handover: preservedHandoverDto(details),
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
  countedCash: number,
  explanation: string | null,
) {
  const cash = await readShiftCash(tx, shift);
  if (countedCash !== cash.expectedCash && explanation === null) {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      "Explain the counted cash difference before closing.",
    );
  }
  const handover = pendingHandoverDto(await findPendingHandover(tx));
  const details = shiftClosedDetailsPayload(
    shift,
    cash,
    handover,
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
    return writeShiftClose(tx, shift, actor.id, input.countedCash, explanation);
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

/**
 * One shift's reconciliation detail. A closed shift reports the expected cash
 * and the handover preserved by its close snapshot; an open shift reports the
 * live running totals with null close fields and no handover. Reads use one
 * consistent snapshot and write nothing.
 */
export async function readShiftReportDetail(token: string, shiftId: number) {
  await transaction((tx) => authorize(tx, token, SHIFTS_REPORT_PERMISSION));
  return transaction(async (tx) => {
    const row = await findShiftReport(tx, shiftId);
    if (row === null) throw new ApiError(404, "SHIFT_NOT_FOUND");
    const cash = await readShiftCash(tx, row, row.previousShift?.countedCash ?? 0);
    if (row.closedAt === null) return shiftDetailDto(row, cash, null, null);
    const evidence = await findShiftCloseEvidence(tx, row.id);
    return shiftDetailDto(row, cash, evidence.expectedCash, evidence.handover);
  }, "RepeatableRead");
}
