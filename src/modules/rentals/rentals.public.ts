import { ApiError } from "../../common/api-error.ts";
import type { Transaction } from "../../database/transaction.ts";
import { MAX_ACTIVE_RENTAL_LOCK_ATTEMPTS } from "./rentals.constants.ts";
import {
  linkRentalChargeOrder,
  lockRentalRow,
  readRentalChain,
  type RentalContext,
} from "./rentals.repository.ts";

/** An active rental together with every rental in its transfer chain. */
export type LockedActiveRental = RentalContext & { chainIds: number[] };

/**
 * Lock one rental row in any lifecycle state inside the caller's transaction
 * and return its context. Rejects a missing rental with `404 RENTAL_NOT_FOUND`.
 * Callers still own the lifecycle decision; use `lockActiveRental` when service
 * must attach to the current stay.
 */
export async function lockRental(
  tx: Transaction,
  rentalId: number,
): Promise<RentalContext> {
  const rental = await lockRentalRow(tx, rentalId);
  if (rental === null) throw new ApiError(404, "RENTAL_NOT_FOUND");
  return rental;
}

/** Rentals in one transfer chain, ordered from the oldest stay to the current one. */
export function readRentalChainIds(
  tx: Transaction,
  rentalId: number,
): Promise<number[]> {
  return readRentalChain(tx, rentalId);
}

/** Attach the order that owns one rental's room charge. The caller holds the rental lock. */
export function attachRoomChargeOrder(
  tx: Transaction,
  rentalId: number,
  orderId: number,
): Promise<{ id: number }> {
  return linkRentalChargeOrder(tx, rentalId, orderId);
}

async function lockActiveRentalAttempt(
  tx: Transaction,
  rentalId: number,
  attempt: number,
  previousCheckedOutId?: number,
): Promise<LockedActiveRental> {
  const chainIds = await readRentalChain(tx, rentalId);
  const currentId = chainIds.at(-1);
  if (currentId === undefined) throw new ApiError(404, "RENTAL_NOT_FOUND");
  if (currentId === previousCheckedOutId) {
    throw new ApiError(409, "RENTAL_NOT_IN_USE");
  }
  const rental = await lockRental(tx, currentId);
  if (rental.checkedOutAt === null) return { ...rental, chainIds };
  // A transfer that committed between the chain read and this lock leaves the
  // resolved rental checked out; follow the chain again from the same entry.
  if (attempt >= MAX_ACTIVE_RENTAL_LOCK_ATTEMPTS) {
    throw new ApiError(409, "RENTAL_NOT_IN_USE");
  }
  return lockActiveRentalAttempt(tx, rentalId, attempt + 1, currentId);
}

/**
 * Resolve a rental or any earlier rental of its transfer chain to the current
 * stay, lock that row with a transaction-scoped InnoDB `FOR UPDATE` lock, and
 * reject a missing rental with `404 RENTAL_NOT_FOUND` or a closed stay with
 * `409 RENTAL_NOT_IN_USE`. Never uses a session-scoped `GET_LOCK()`.
 *
 * The returned `chainIds` carry every rental of the stay, so callers can find
 * the one open order regardless of which rental a transfer replaced.
 */
export function lockActiveRental(
  tx: Transaction,
  rentalId: number,
): Promise<LockedActiveRental> {
  return lockActiveRentalAttempt(tx, rentalId, 1);
}
