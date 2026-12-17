import { createHash } from 'node:crypto';
import { ApiError } from '../../common/api-error.ts';
import type { Transaction } from '../../database/transaction.ts';

/** Lock-name prefix; MySQL and MariaDB reject a named lock longer than 64 characters. */
const IDENTITY_LOCK_NAME_PREFIX = 'cafeinn:room-booking:';
const IDENTITY_LOCK_DIGEST_LENGTH = 32;

/**
 * Seconds a creator waits for another transaction that is writing a booking for the same
 * customer. The wait is bounded so a stuck holder cannot pin a request for the whole
 * transaction timeout.
 */
export const BOOKING_IDENTITY_LOCK_TIMEOUT_SECONDS = 5;

const LOCK_ACQUIRED = 1;

/**
 * Server-side name of the advisory lock that serialises one normalized customer identity.
 * Identity keys are hashed so an email key never exceeds the 64-character lock-name limit.
 */
export function bookingIdentityLockName(identityKey: string): string {
  const digest = createHash('sha256').update(identityKey).digest('hex');
  return IDENTITY_LOCK_NAME_PREFIX + digest.slice(0, IDENTITY_LOCK_DIGEST_LENGTH);
}

async function acquireIdentityLock(tx: Transaction, name: string): Promise<void> {
  const rows = await tx.$queryRaw`
    SELECT GET_LOCK(${name}, ${BOOKING_IDENTITY_LOCK_TIMEOUT_SECONDS}) AS acquired
  `;
  const acquired = (rows as { acquired?: unknown }[])[0]?.acquired;
  if (Number(acquired) !== LOCK_ACQUIRED) {
    throw new ApiError(409, 'BOOKING_CONFLICT');
  }
}

async function releaseIdentityLock(tx: Transaction, name: string): Promise<void> {
  await tx.$queryRaw`SELECT RELEASE_LOCK(${name})`;
}

/**
 * Serialises booking creation per normalized customer identity, in sorted key order, then runs
 * `work` inside the same transaction. Phone and email keys lock independently, so two customers
 * that share no identity key never wait for each other.
 *
 * Named locks are session-scoped, not transactional: MySQL and MariaDB keep them across COMMIT
 * and ROLLBACK. They are therefore released in `finally` on the transaction's own connection.
 * That release happens before Prisma commits, so the booking creation that runs inside `work`
 * also takes row locks on the same-customer bookings it read; a concurrent insert of the same
 * customer blocks that read until its creator settles instead of being missed.
 */
export async function withBookingIdentityLocks<T>(
  tx: Transaction,
  identityKeys: readonly string[],
  work: () => Promise<T>,
): Promise<T> {
  const names = [...new Set(identityKeys)]
    .sort((left, right) => left.localeCompare(right))
    .map(bookingIdentityLockName);
  const held: string[] = [];
  try {
    for (const name of names) {
      // Sequential by necessity: each lock must be granted on this session before the next one,
      // and a failure has to release the locks that were already granted.
      await acquireIdentityLock(tx, name); // NOSONAR
      held.push(name);
    }
    return await work();
  } finally {
    // A deadlock or transaction timeout can prevent the release statement from running on `tx`;
    // the caller is already unwinding with the real error, and returning the connection to the
    // pool with `resetAfterUse: true` resets session state (releasing any held locks on MariaDB)
    // or destroys the connection when reset fails.
    for (const name of held) {
      await releaseIdentityLock(tx, name).catch(() => undefined); // NOSONAR
    }
  }
}
