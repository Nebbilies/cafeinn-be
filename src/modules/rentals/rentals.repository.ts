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
  readyConfirmedAt: true,
  hourlyRate: true,
  minimumDurationMinutes: true,
  roundingMinutes: true,
  amount: true,
} as const;

export type RentalContext = Prisma.RoomRentalGetPayload<{
  select: typeof rentalContextFields;
}>;

/** Returns active and checked-out-unready rentals that physically block a move target. */
export function listRoomRentalsBlockingMove(
  tx: Transaction,
  roomIds: number[],
): Promise<{ roomId: number; checkedOutAt: Date | null }[]> {
  if (roomIds.length === 0) return Promise.resolve([]);
  return tx.roomRental.findMany({
    where: { roomId: { in: roomIds }, readyConfirmedAt: null },
    select: { roomId: true, checkedOutAt: true },
  });
}

type RawRentalContextRow = {
  id: number | bigint;
  roomId: number | bigint;
  roomBookingId: number | bigint | null;
  roomChargeOrderId: number | bigint | null;
  checkedInAt: Date;
  expectedCheckoutAt: Date;
  checkedOutAt: Date | null;
  readyConfirmedAt: Date | null;
  hourlyRate: number | bigint;
  minimumDurationMinutes: number | bigint;
  roundingMinutes: number | bigint;
  amount: number | bigint | null;
};

function nullableNumber(value: number | bigint | null): number | null {
  return value === null ? null : Number(value);
}

function toRentalContext(row: RawRentalContextRow): RentalContext {
  return {
    id: Number(row.id),
    roomId: Number(row.roomId),
    roomBookingId: nullableNumber(row.roomBookingId),
    roomChargeOrderId: nullableNumber(row.roomChargeOrderId),
    checkedInAt: row.checkedInAt,
    expectedCheckoutAt: row.expectedCheckoutAt,
    checkedOutAt: row.checkedOutAt,
    readyConfirmedAt: row.readyConfirmedAt,
    hourlyRate: Number(row.hourlyRate),
    minimumDurationMinutes: Number(row.minimumDurationMinutes),
    roundingMinutes: Number(row.roundingMinutes),
    amount: nullableNumber(row.amount),
  };
}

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

const RENTAL_CONTEXT_COLUMNS = Prisma.sql`
  id, room_id AS roomId, room_booking_id AS roomBookingId,
  room_charge_order_id AS roomChargeOrderId, checked_in_at AS checkedInAt,
  expected_checkout_at AS expectedCheckoutAt, checked_out_at AS checkedOutAt,
  ready_confirmed_at AS readyConfirmedAt,
  hourly_rate AS hourlyRate, minimum_duration_minutes AS minimumDurationMinutes,
  rounding_minutes AS roundingMinutes, amount`;

/**
 * Lock one rental row with a transaction-scoped InnoDB lock and read its
 * context. InnoDB releases the lock on commit, rollback, or connection loss, so
 * no session-scoped named lock is involved.
 */
export async function lockRentalRow(
  tx: Transaction,
  rentalId: number,
): Promise<RentalContext | null> {
  const rows = await tx.$queryRaw<RawRentalContextRow[]>`
    SELECT ${RENTAL_CONTEXT_COLUMNS}
    FROM room_rentals WHERE id = ${rentalId} FOR UPDATE`;
  const [row] = rows;
  return row === undefined ? null : toRentalContext(row);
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
  const rows = await tx.$queryRaw<RawRentalContextRow[]>`
    SELECT ${RENTAL_CONTEXT_COLUMNS}
    FROM room_rentals WHERE id IN (${Prisma.join(ordered)}) ORDER BY id ASC FOR UPDATE`;
  const entries: [number, RentalContext][] = rows.map((row) => {
    const rental = toRentalContext(row);
    return [rental.id, rental];
  });
  return new Map(entries);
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

/**
 * Rewrite the finalized room-charge amount of one locked rental. Check-in,
 * check-out, and readiness state stay untouched; callers own the decision that
 * the new amount never falls below what was already collected.
 */
export function updateRentalAmountRow(
  tx: Transaction,
  rentalId: number,
  amount: number,
) {
  return tx.roomRental.update({
    where: { id: rentalId },
    data: { amount },
    select: { id: true, amount: true },
  });
}

const rentalDetailSelect = {
  id: true,
  roomId: true,
  roomBookingId: true,
  roomChargeOrderId: true,
  contactName: true,
  phone: true,
  guestCount: true,
  checkedInAt: true,
  expectedCheckoutAt: true,
  checkedOutAt: true,
  readyConfirmedAt: true,
  hourlyRate: true,
  minimumDurationMinutes: true,
  roundingMinutes: true,
  amount: true,
  room: { select: { id: true, code: true, name: true } },
  roomBooking: { select: { id: true, contactName: true, phone: true } },
} as const;

export type RentalDetailRow = Prisma.RoomRentalGetPayload<{
  select: typeof rentalDetailSelect;
}>;

export type RentalDetailChain = {
  rental: RentalDetailRow;
  chainIds: number[];
  movedFromRentalId: number | null;
  movedToRentalId: number | null;
};

/**
 * Loads one rental with its room, optional booking reference, and resolved
 * transfer chain neighbors (`movedFromRentalId`, `movedToRentalId`).
 */
export async function findRentalDetailWithChain(
  tx: Transaction,
  rentalId: number,
): Promise<RentalDetailChain | null> {
  const rental = await tx.roomRental.findUnique({
    where: { id: rentalId },
    select: rentalDetailSelect,
  });
  if (rental === null) return null;
  const chainIds = await readRentalChain(tx, rentalId);
  const index = chainIds.indexOf(rentalId);
  const movedFromRentalId = index > 0 ? (chainIds[index - 1] ?? null) : null;
  const movedToRentalId =
    index >= 0 && index < chainIds.length - 1
      ? (chainIds[index + 1] ?? null)
      : null;
  return { rental, chainIds, movedFromRentalId, movedToRentalId };
}

/** One rental of a booking as the booking view shows it. */
export type BookingRentalRow = {
  id: number;
  roomBookingId: number | null;
  checkedOutAt: Date | null;
  readyConfirmedAt: Date | null;
};

/**
 * Rentals of the requested bookings, newest ID first, so the first row per booking is its
 * latest rental (a transfer appends a rental to the same booking).
 */
export function listLatestRentalsForBookings(
  tx: Transaction,
  bookingIds: readonly number[],
): Promise<BookingRentalRow[]> {
  const ids = [...new Set(bookingIds)];
  if (ids.length === 0) return Promise.resolve([]);
  return tx.roomRental.findMany({
    where: { roomBookingId: { in: ids } },
    orderBy: [{ roomBookingId: "asc" }, { id: "desc" }],
    select: {
      id: true,
      roomBookingId: true,
      checkedOutAt: true,
      readyConfirmedAt: true,
    },
  });
}
