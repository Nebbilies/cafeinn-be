import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  CASHIER_SHIFT_ENTITY_TYPE,
  SHIFTS_MANAGE_PERMISSION,
} from "./constants/shifts.constants.ts";
import { openingBalanceFor, readShiftCash } from "./shifts.expected-cash.ts";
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
  shiftDto,
} from "./shifts.presenter.ts";
import {
  createCashierShift,
  createShiftCashMovement,
  findLatestClosedShift,
  findOpenShift,
  lockShiftRow,
} from "./shifts.repository.ts";
import type { OpenShiftInput, ShiftCashMovementInput } from "./shifts.schema.ts";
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
    await lockShiftRow(tx, shift.id);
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
