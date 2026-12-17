import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { isMysqlLockConflict } from "../../database/mysql-lock-conflict.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  CASHIER_SHIFT_ENTITY_TYPE,
  SHIFT_LOCK_ATTEMPTS,
  SHIFTS_MANAGE_PERMISSION,
} from "./constants/shifts.constants.ts";
import { shiftDto } from "./shifts.presenter.ts";
import {
  createCashierShift,
  findLatestClosedShift,
  findOpenShift,
  lockShiftWriteSentinel,
  waitShiftWriteSentinel,
} from "./shifts.repository.ts";
import type { OpenShiftInput } from "./shifts.schema.ts";

/**
 * Acquire the sentinel row inside the caller's transaction. Immediate attempts
 * use `NOWAIT` so a competing writer is rejected by the server instead of
 * parking; the last bounded attempt waits, then the state check reports
 * `SHIFT_ALREADY_OPEN`. A lock wait that still times out is reported as a
 * stable 409 rather than an internal error.
 */
async function acquireShiftWriteLock(tx: Transaction, attempt = 1): Promise<void> {
  try {
    if (attempt >= SHIFT_LOCK_ATTEMPTS) {
      await waitShiftWriteSentinel(tx);
      return;
    }
    await lockShiftWriteSentinel(tx);
  } catch (error) {
    if (!isMysqlLockConflict(error)) throw error;
    if (attempt >= SHIFT_LOCK_ATTEMPTS) {
      throw new ApiError(409, "SHIFT_WRITE_CONFLICT");
    }
    return acquireShiftWriteLock(tx, attempt + 1);
  }
}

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
