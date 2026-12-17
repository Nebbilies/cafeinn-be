import { setTimeout as delay } from 'node:timers/promises';
import { ApiError } from '../../common/api-error.ts';
import { isMysqlLockConflict } from '../../database/mysql-lock-conflict.ts';
import { transaction, type Transaction } from '../../database/transaction.ts';
import type { Prisma } from '../../generated/prisma/client.ts';
import { BOOKING_WRITE_RETRY_DELAYS_MS } from './bookings.constants.ts';

/** Retries only after the failed transaction has ended and released its locks. */
export async function bookingTransaction<T>(
  work: (tx: Transaction) => Promise<T>,
  isolation: Prisma.TransactionIsolationLevel = 'ReadCommitted',
  retryIndex = 0,
): Promise<T> {
  try {
    return await transaction(work, isolation);
  } catch (error) {
    if (!isMysqlLockConflict(error)) throw error;
  }
  const retryDelay: number | undefined = BOOKING_WRITE_RETRY_DELAYS_MS[retryIndex];
  if (retryDelay === undefined) throw new ApiError(409, 'BOOKING_CONFLICT');
  await delay(retryDelay);
  return bookingTransaction(work, isolation, retryIndex + 1);
}
