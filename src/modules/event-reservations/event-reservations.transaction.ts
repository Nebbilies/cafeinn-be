import { ApiError } from "../../common/api-error.ts";
import { isMysqlLockConflict } from "../../database/mysql-lock-conflict.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import type { Prisma } from "../../generated/prisma/client.ts";
import { BOOKING_WRITE_ATTEMPTS } from "./constants/event-reservations.constants.ts";

export async function bookingTransaction<T>(
  work: (tx: Transaction) => Promise<T>,
  isolation: Prisma.TransactionIsolationLevel = "ReadCommitted",
): Promise<T> {
  for (let attempt = 0; attempt < BOOKING_WRITE_ATTEMPTS; attempt += 1) {
    try {
      return await transaction(work, isolation); // NOSONAR -- retries require the preceding transaction to settle.
    } catch (error) {
      if (error instanceof ApiError && error.code === "STALE_PROGRAM") break;
      if (!isMysqlLockConflict(error)) throw error;
    }
  }
  throw new ApiError(409, "EVENT_BOOKING_CONFLICT");
}
