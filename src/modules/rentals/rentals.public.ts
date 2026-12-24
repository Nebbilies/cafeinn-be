import { ApiError } from "../../common/api-error.ts";
import type { Transaction } from "../../database/transaction.ts";
import {
  MAX_ACTIVE_RENTAL_LOCK_ATTEMPTS,
  RENTAL_TRANSFER_CHANGED,
} from "./rentals.constants.ts";
import {
  linkRentalChargeOrder,
  lockRentalRow,
  lockRentalRowsOrdered,
  readRentalChain,
  updateRentalAmountRow,
  type RentalContext,
} from "./rentals.repository.ts";

export {
  lockRentalRowsOrdered as lockRoomRentalRows,
  RENTAL_TRANSFER_EDGES_CTE,
} from "./rentals.repository.ts";

/** An active rental together with every rental in its transfer chain. */
export type LockedActiveRental = RentalContext & { chainIds: number[] };

/** One rental locked alongside the current head of its transfer chain. */
export type LockedRentalWithChain = {
  rental: RentalContext;
  currentId: number;
  chainIds: number[];
};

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

async function lockRentalWithChainAttempt(
  tx: Transaction,
  rentalId: number,
  attempt: number,
): Promise<LockedRentalWithChain> {
  const chainIds = await readRentalChain(tx, rentalId);
  const currentId = chainIds.at(-1);
  if (currentId === undefined) throw new ApiError(404, "RENTAL_NOT_FOUND");
  const locked = await lockRentalRowsOrdered(tx, [rentalId, currentId]);
  const rental = locked.get(rentalId);
  const current = locked.get(currentId);
  if (rental === undefined || current === undefined) {
    throw new ApiError(404, "RENTAL_NOT_FOUND");
  }
  if (current.checkedOutAt !== null) {
    const refreshedChain = await readRentalChain(tx, rentalId);
    if (refreshedChain.at(-1) !== currentId) {
      if (attempt >= MAX_ACTIVE_RENTAL_LOCK_ATTEMPTS) {
        throw new ApiError(409, RENTAL_TRANSFER_CHANGED);
      }
      return lockRentalWithChainAttempt(tx, rentalId, attempt + 1);
    }
  }
  return { rental, currentId, chainIds };
}

/**
 * Lock both `rentalId` and the current head of its transfer chain in ascending
 * ID order so room-charge linkage on an earlier rental serializes cleanly with
 * counter orders on the current stay without deadlocking. Throws
 * `409 RENTAL_TRANSFER_CHANGED` when the chain head keeps moving past the
 * bounded lock attempts.
 */
export function lockRentalWithChain(
  tx: Transaction,
  rentalId: number,
): Promise<LockedRentalWithChain> {
  return lockRentalWithChainAttempt(tx, rentalId, 1);
}

/**
 * Persist the adjusted room-charge amount of one rental the caller already
 * locked. The stay's check-in, check-out, and readiness state are untouched.
 */
export function updateRentalAmount(
  tx: Transaction,
  rentalId: number,
  amount: number,
): Promise<{ id: number; amount: number | null }> {
  return updateRentalAmountRow(tx, rentalId, amount);
}
