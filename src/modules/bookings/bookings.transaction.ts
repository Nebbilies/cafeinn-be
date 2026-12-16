import { ApiError } from '../../common/api-error.ts';
import { isMysqlLockConflict } from '../../database/mysql-lock-conflict.ts';
import { transaction, type Transaction } from '../../database/transaction.ts';
import type { Prisma } from '../../generated/prisma/client.ts';
import { BOOKING_WRITE_ATTEMPTS } from './bookings.constants.ts';

/**
 * Runs one booking write in a transaction and retries a bounded number of times when InnoDB
 * reports a deadlock or lock-wait timeout, because the room and identity locks of two creators
 * can interleave. Exhaustion becomes the documented 409 BOOKING_CONFLICT; a raw driver error
 * never escapes as a 500.
 */
export async function bookingTransaction<T>(
  work: (tx: Transaction) => Promise<T>,
  isolation: Prisma.TransactionIsolationLevel = 'ReadCommitted',
): Promise<T> {
  try {
    return await attemptBookingWrite(work, isolation, BOOKING_WRITE_ATTEMPTS);
  } catch (error) {
    if (isMysqlLockConflict(error)) throw new ApiError(409, 'BOOKING_CONFLICT');
    throw error;
  }
}

async function attemptBookingWrite<T>(
  work: (tx: Transaction) => Promise<T>,
  isolation: Prisma.TransactionIsolationLevel,
  attemptsLeft: number,
): Promise<T> {
  try {
    return await transaction(work, isolation);
  } catch (error) {
    if (attemptsLeft <= 1 || !isMysqlLockConflict(error)) throw error;
  }
  return attemptBookingWrite(work, isolation, attemptsLeft - 1);
}
