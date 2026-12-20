import { setTimeout as wait } from "node:timers/promises";
import { ApiError } from "../../common/api-error.ts";
import { isMysqlLockConflict } from "../../database/mysql-lock-conflict.ts";
import type { Transaction } from "../../database/transaction.ts";
import {
  SHIFT_LOCK_ATTEMPTS,
  SHIFT_LOCK_RETRY_DELAY_MS,
} from "./constants/shifts.constants.ts";
import { lockShiftWriteSentinel } from "./shifts.repository.ts";

/**
 * Acquire the sentinel row inside the caller's transaction using bounded
 * `FOR UPDATE NOWAIT` retries with short backoff. Because no query blocks
 * indefinitely in InnoDB, the lock wait cannot outlast the 15-second
 * transaction deadline, and exhaustion always maps to `409 SHIFT_WRITE_CONFLICT`.
 */
export async function acquireShiftWriteLock(
  tx: Transaction,
  attempt = 1,
): Promise<void> {
  try {
    await lockShiftWriteSentinel(tx);
  } catch (error) {
    if (!isMysqlLockConflict(error)) throw error;
    if (attempt >= SHIFT_LOCK_ATTEMPTS) {
      throw new ApiError(409, "SHIFT_WRITE_CONFLICT");
    }
    await wait(SHIFT_LOCK_RETRY_DELAY_MS * attempt);
    return acquireShiftWriteLock(tx, attempt + 1);
  }
}
