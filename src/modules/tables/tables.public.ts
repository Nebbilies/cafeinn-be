import { ApiError } from "../../common/api-error.ts";
import type { Transaction } from "../../database/transaction.ts";
import { findArea, lockServiceAreas } from "./tables.repository.ts";

/**
 * Lock service areas in ascending unique ID order inside the caller's transaction.
 * Always call after actor authorization locks the employee row.
 */
export function lockAreas(tx: Transaction, ids: readonly number[]) {
  return lockServiceAreas(tx, ids);
}

/**
 * Enforce that a service area exists, is not soft-deleted, is ACTIVE, and has kind ACOUSTIC.
 * Participates in the caller's transaction; hold the area lock before calling when serializing
 * against concurrent area or program mutations.
 */
export async function requireAcousticArea(tx: Transaction, id: number) {
  const area = await findArea(tx, id);
  if (!area) throw new ApiError(404, "AREA_NOT_FOUND");
  if (area.deletedAt || area.status !== "ACTIVE" || area.kind !== "ACOUSTIC") {
    throw new ApiError(422, "AREA_UNAVAILABLE");
  }
}
