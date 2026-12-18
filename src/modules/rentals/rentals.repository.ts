import { Prisma } from "../../generated/prisma/client.ts";
import type { Transaction } from "../../database/transaction.ts";

export const rentalContextFields = {
  id: true,
  roomId: true,
  roomBookingId: true,
  roomChargeOrderId: true,
  checkedInAt: true,
  expectedCheckoutAt: true,
  checkedOutAt: true,
  hourlyRate: true,
  minimumDurationMinutes: true,
  roundingMinutes: true,
  amount: true,
} as const;

export type RentalContext = Prisma.RoomRentalGetPayload<{
  select: typeof rentalContextFields;
}>;

/**
 * Shared `moves` and `rental_edges` CTE clauses for room-transfer resolution.
 * One unambiguous successor whose check-in equals the predecessor's check-out
 * forms an edge; ambiguous or hand-edited movement rows add no edge.
 */
export const RENTAL_TRANSFER_EDGES_CTE = Prisma.sql`
    moves AS (
      SELECT COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(details, '$.from_rental_id')), 'null'),
                      JSON_UNQUOTE(JSON_EXTRACT(details, '$.oldRentalId'))) AS from_id,
             COALESCE(NULLIF(JSON_UNQUOTE(JSON_EXTRACT(details, '$.to_rental_id')), 'null'),
                      JSON_UNQUOTE(JSON_EXTRACT(details, '$.newRentalId'))) AS to_id
      FROM audit_logs
      WHERE action = 'ROOM_MOVED' AND entity_type = 'RoomRental'
    ),
    rental_edges AS (
      SELECT source.id AS source_id, MIN(destination.id) AS destination_id
      FROM moves
      JOIN room_rentals source ON CAST(source.id AS CHAR) = moves.from_id
      JOIN room_rentals destination ON CAST(destination.id AS CHAR) = moves.to_id
      WHERE destination.id > source.id AND source.checked_out_at = destination.checked_in_at
      GROUP BY source.id
      HAVING COUNT(DISTINCT destination.id) = 1
    )`;

function rentalChainCte(rentalId: number) {
  return Prisma.sql`
    WITH RECURSIVE ${RENTAL_TRANSFER_EDGES_CTE},
    ancestors AS (
      SELECT rental.id AS rental_id
      FROM room_rentals rental WHERE rental.id = ${rentalId}
      UNION ALL
      SELECT edges.source_id
      FROM ancestors JOIN rental_edges edges ON edges.destination_id = ancestors.rental_id
    ),
    chain AS (
      SELECT rental_id FROM ancestors
      UNION ALL
      SELECT edges.destination_id
      FROM chain JOIN rental_edges edges ON edges.source_id = chain.rental_id
    )
    SELECT DISTINCT CAST(rental_id AS SIGNED) AS rentalId FROM chain ORDER BY rentalId`;
}

/** Rentals in one transfer chain, ordered from the oldest stay to the current one. */
export async function readRentalChain(
  tx: Transaction,
  rentalId: number,
): Promise<number[]> {
  const rows = await tx.$queryRaw<
    { rentalId: bigint }[]
  >`${rentalChainCte(rentalId)}`;
  return rows.map((row) => Number(row.rentalId));
}

/**
 * Lock one rental row with a transaction-scoped InnoDB lock and read its
 * context. InnoDB releases the lock on commit, rollback, or connection loss, so
 * no session-scoped named lock is involved.
 */
export async function lockRentalRow(
  tx: Transaction,
  rentalId: number,
): Promise<RentalContext | null> {
  const rows = await tx.$queryRaw<
    { id: number | bigint }[]
  >`SELECT id FROM room_rentals WHERE id = ${rentalId} FOR UPDATE`;
  if (rows.length === 0) return null;
  return tx.roomRental.findUnique({
    where: { id: rentalId },
    select: rentalContextFields,
  });
}

/**
 * Batch-lock a deduplicated set of rental rows in ascending ID order so callers
 * that lock both an earlier rental and the current stay never deadlock.
 */
export async function lockRentalRowsOrdered(
  tx: Transaction,
  rentalIds: readonly number[],
): Promise<Map<number, RentalContext>> {
  const ordered = [...new Set(rentalIds)].sort((a, b) => a - b);
  if (ordered.length === 0) return new Map();
  await tx.$queryRaw<
    { id: number | bigint }[]
  >`SELECT id FROM room_rentals WHERE id IN (${Prisma.join(ordered)}) ORDER BY id ASC FOR UPDATE`;
  const rows = await tx.roomRental.findMany({
    where: { id: { in: ordered } },
    select: rentalContextFields,
  });
  return new Map(rows.map((row) => [row.id, row]));
}

/** Attach the order that owns one rental's room charge. Callers hold the rental lock. */
export function linkRentalChargeOrder(
  tx: Transaction,
  rentalId: number,
  orderId: number,
) {
  return tx.roomRental.update({
    where: { id: rentalId },
    data: { roomChargeOrderId: orderId },
    select: { id: true },
  });
}
