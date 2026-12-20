import { ApiError } from "../../common/api-error.ts";
import type { Transaction } from "../../database/transaction.ts";
import {
  findDiningTableContext,
  findDiningTablePage,
  lockDiningTable,
  markDiningTableOccupied,
  type DiningTableContext,
} from "./dining-tables.repository.ts";
import { findArea, lockServiceAreas } from "./tables.repository.ts";
import type { DiningTableListQuery } from "./dining-tables.schema.ts";

export type LockedTableContext = DiningTableContext;

/** Return table choices for an area already authorized by the calling module. */
export async function listActiveTableOptions(
  tx: Transaction,
  areaId: number,
  query: Pick<DiningTableListQuery, "page" | "pageSize" | "search">,
) {
  const { items, pagination } = await findDiningTablePage(tx, {
    ...query, areaId, status: "ACTIVE", sort: "code.asc",
  });
  return { items: items.map(({ id, code }) => ({ id, code })), pagination };
}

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

/**
 * Lock a dining table row for update and load the table together with its area status
 * and deletion marker inside the caller's transaction. Rejects missing or soft-deleted tables.
 *
 * Only the dining-table row is locked; the area is read without an additional lock so occupy
 * and release operations do not contend on area locks.
 *
 * Future dine-in order creation MUST call `lockTableContext`, then `assertTableServiceable`,
 * then `occupyTable`, and only then insert the order. Concurrent order insertion and table
 * release serialize on the dining-table row lock; if an order writer bypasses this seam,
 * that serialization guarantee does not hold.
 */
export async function lockTableContext(
  tx: Transaction,
  tableId: number,
): Promise<LockedTableContext> {
  await lockDiningTable(tx, tableId);
  const table = await findDiningTableContext(tx, tableId);
  if (table?.deletedAt !== null) {
    throw new ApiError(404, "TABLE_NOT_FOUND");
  }
  return table;
}

/**
 * Enforce that a locked table context represents a live serviceable table:
 * non-deleted table and area, table status `ACTIVE`, and area status `ACTIVE`.
 */
export function assertTableServiceable(context: LockedTableContext): void {
  if (context.deletedAt !== null) {
    throw new ApiError(404, "TABLE_NOT_FOUND");
  }
  if (context.status !== "ACTIVE") {
    throw new ApiError(422, "TABLE_UNAVAILABLE");
  }
  if (context.area.deletedAt !== null || context.area.status !== "ACTIVE") {
    throw new ApiError(422, "AREA_UNAVAILABLE");
  }
}

/**
 * Idempotently mark a live dining table `OCCUPIED` inside the caller's transaction without
 * writing an occupancy audit row.
 *
 * Callers must hold the table lock via `lockTableContext` and validate serviceability via
 * `assertTableServiceable` before calling this primitive. Future dine-in order creation
 * must call `lockTableContext` -> `assertTableServiceable` -> `occupyTable` -> insert order,
 * and remains responsible for enforcing the one-open-order rule and its own order audit.
 *
 * No release primitive is exposed on this seam; only the tables HTTP release operation may
 * transition a table back to `VACANT`.
 */
export async function occupyTable(
  tx: Transaction,
  tableId: number,
): Promise<void> {
  const table = await findDiningTableContext(tx, tableId);
  if (table?.deletedAt !== null) {
    throw new ApiError(404, "TABLE_NOT_FOUND");
  }
  if (table.occupancy !== "OCCUPIED") {
    await markDiningTableOccupied(tx, tableId);
  }
}
