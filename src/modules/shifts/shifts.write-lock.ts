import { ApiError } from "../../common/api-error.ts";
import { isMysqlLockConflict } from "../../database/mysql-lock-conflict.ts";
import type { Transaction } from "../../database/transaction.ts";
import { SHIFT_LOCK_ATTEMPTS } from "./constants/shifts.constants.ts";
import {
  lockShiftWriteSentinel,
  waitShiftWriteSentinel,
} from "./shifts.repository.ts";

/**
 * Acquire the sentinel row inside the caller's transaction. Immediate attempts
 * use `NOWAIT` so a competing writer is rejected by the server instead of
 * parking; the last bounded attempt waits, then the state check reports the
 * shift state. A lock wait that still times out is reported as a stable 409
 * rather than an internal error.
 */
export async function acquireShiftWriteLock(
  tx: Transaction,
  attempt = 1,
): Promise<void> {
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
