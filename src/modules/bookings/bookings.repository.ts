import { Prisma } from '../../generated/prisma/client.ts';
import { MILLISECONDS_PER_DAY } from '../../common/constants/time.constants.ts';
import { pageOffset } from '../../common/pagination.ts';
import type { Transaction } from '../../database/transaction.ts';
import { vietnamMidnight, type TimeWindow } from '../../common/utils/time-interval.ts';
import { holdCutoff, readBookingPolicy } from './bookings.policy.ts';
import type { RoomBookingListQuery } from './bookings.schema.ts';

const maintenanceBookingSelect = {
  id: true,
  roomId: true,
  contactName: true,
  email: true,
  phone: true,
  guestCount: true,
  expectedCheckinAt: true,
  expectedCheckoutAt: true,
  status: true,
} as const;

export type MaintenanceBookingRow = Prisma.RoomBookingGetPayload<{
  select: typeof maintenanceBookingSelect;
}>;

export async function lockRoomBookings(
  tx: Transaction,
  ids: readonly number[],
): Promise<void> {
  const unique = [...new Set(ids)].sort((left, right) => left - right);
  if (unique.length === 0) return;
  await tx.$queryRaw`
    SELECT id FROM room_bookings
    WHERE id IN (${Prisma.join(unique)})
    ORDER BY id FOR UPDATE
  `;
}

/**
 * Lists HELD bookings that still hold their room: the scheduled checkout has not passed and the
 * booked start plus the configured hold grace lies in the future.
 */
export async function listUnexpiredHeldBookingRows(
  tx: Transaction,
  roomId: number,
  now: Date,
): Promise<MaintenanceBookingRow[]> {
  const policy = await readBookingPolicy(tx);
  return tx.roomBooking.findMany({
    where: {
      roomId,
      status: 'HELD',
      expectedCheckoutAt: { gt: now },
      expectedCheckinAt: { gt: holdCutoff(now, policy.holdGraceMinutes) },
    },
    orderBy: [{ expectedCheckinAt: 'asc' }, { id: 'asc' }],
    select: maintenanceBookingSelect,
  });
}

/**
 * Reads the holds whose deadline has elapsed: `HELD` bookings whose booked start is at or before
 * `holdCutoff`, the exact complement of `isEffectiveHold`, so the sweep and lazy expiry agree on
 * one predicate. Rows arrive in ascending room then booking order, which is the order the sweep
 * locks and releases them in. `limit` bounds one pass.
 */
export async function listDueHeldBookingRows(
  tx: Transaction,
  now: Date,
  limit: number,
): Promise<{ id: number; roomId: number }[]> {
  const policy = await readBookingPolicy(tx);
  return tx.roomBooking.findMany({
    where: {
      status: 'HELD',
      expectedCheckinAt: { lte: holdCutoff(now, policy.holdGraceMinutes) },
    },
    orderBy: [{ roomId: 'asc' }, { id: 'asc' }],
    take: limit,
    select: { id: true, roomId: true },
  });
}

/**
 * Lists `HELD` booking IDs on one room whose hold grace has elapsed at `now`
 * (`expectedCheckinAt <= holdCutoff`), optionally narrowed to stays intersecting `interval`.
 */
export async function listExpiredHeldBookingIdsForRoom(
  tx: Transaction,
  roomId: number,
  now: Date,
  interval?: TimeWindow,
): Promise<number[]> {
  const policy = await readBookingPolicy(tx);
  const rows = await tx.roomBooking.findMany({
    where: {
      roomId,
      status: 'HELD',
      AND: [
        { expectedCheckinAt: { lte: holdCutoff(now, policy.holdGraceMinutes) } },
        ...(interval === undefined
          ? []
          : [
              { expectedCheckinAt: { lt: interval.end } },
              { expectedCheckoutAt: { gt: interval.start } },
            ]),
      ],
    },
    orderBy: { id: 'asc' },
    select: { id: true },
  });
  return rows.map((row) => row.id);
}

export function findRoomBookingForMaintenance(
  tx: Transaction,
  id: number,
): Promise<MaintenanceBookingRow | null> {
  return tx.roomBooking.findUnique({
    where: { id },
    select: maintenanceBookingSelect,
  });
}

/** Reads the requested bookings in ascending ID order after the caller locked them. */
export function findRoomBookingsForMaintenance(
  tx: Transaction,
  ids: readonly number[],
): Promise<MaintenanceBookingRow[]> {
  return tx.roomBooking.findMany({
    where: { id: { in: [...ids] } },
    orderBy: { id: 'asc' },
    select: maintenanceBookingSelect,
  });
}

export function updateRoomBookingRoomRecord(
  tx: Transaction,
  id: number,
  targetRoomId: number,
): Promise<MaintenanceBookingRow> {
  return tx.roomBooking.update({
    where: { id },
    data: { roomId: targetRoomId },
    select: maintenanceBookingSelect,
  });
}

export function cancelRoomBookingRecord(
  tx: Transaction,
  id: number,
): Promise<MaintenanceBookingRow> {
  return tx.roomBooking.update({
    where: { id },
    data: { status: 'CANCELLED' },
    select: maintenanceBookingSelect,
  });
}

/** Persists a released hold after its deadline; the caller re-checks the deadline under its lock. */
export function noShowRoomBookingRecord(
  tx: Transaction,
  id: number,
): Promise<MaintenanceBookingRow> {
  return tx.roomBooking.update({
    where: { id },
    data: { status: 'NO_SHOW' },
    select: maintenanceBookingSelect,
  });
}

const bookingRecordSelect = {
  id: true,
  roomId: true,
  contactName: true,
  phone: true,
  email: true,
  channel: true,
  guestCount: true,
  expectedCheckinAt: true,
  expectedCheckoutAt: true,
  status: true,
  createdAt: true,
} as const;

export type RoomBookingRecordRow = Prisma.RoomBookingGetPayload<{
  select: typeof bookingRecordSelect;
}>;

/** A booking as it is created: always `HELD`, with the requested interval as its stay. */
export function createHeldRoomBookingRecord(
  tx: Transaction,
  input: {
    roomId: number;
    contactName: string;
    phone: string;
    email: string | null;
    channel: RoomBookingRecordRow['channel'];
    guestCount: number;
    startsAt: Date;
    endsAt: Date;
  },
): Promise<RoomBookingRecordRow> {
  return tx.roomBooking.create({
    data: {
      roomId: input.roomId,
      contactName: input.contactName,
      phone: input.phone,
      email: input.email,
      channel: input.channel,
      guestCount: input.guestCount,
      expectedCheckinAt: input.startsAt,
      expectedCheckoutAt: input.endsAt,
      status: 'HELD',
    },
    select: bookingRecordSelect,
  });
}

/** The contact of one booking that can still block its interval. */
export type EffectiveCustomerBookingRow = {
  id: number;
  phone: string;
  email: string | null;
};

/**
 * Reads and locks every booking that can still block `interval`: an effective hold or a
 * checked-in stay that has not checked out, in any room. Expired holds, cancelled, no-show, and
 * already checked-out stays never count, which matches the room busy-interval predicate: an early
 * check-out ends the stay for its room and for the guest identity at the same instant.
 *
 * The lock is deliberate. A creator releases its per-identity advisory lock before Prisma
 * commits, so an insert that carries the same customer and is still uncommitted must block this
 * read until its creator settles; the row is then visible and the conflict is detected instead
 * of producing a second overlapping booking.
 */
export function lockEffectiveCustomerBookingRows(
  tx: Transaction,
  interval: TimeWindow,
  cutoff: Date,
): Promise<EffectiveCustomerBookingRow[]> {
  return tx.$queryRaw<EffectiveCustomerBookingRow[]>`
    SELECT id, phone, email FROM room_bookings
    WHERE expected_checkin_at < ${interval.end}
      AND expected_checkout_at > ${interval.start}
      AND (
        (
          status = 'CHECKED_IN'
          AND NOT EXISTS (
            SELECT 1 FROM room_rentals rr
            WHERE rr.room_booking_id = room_bookings.id
              AND rr.checked_out_at IS NOT NULL
          )
        )
        OR (status = 'HELD' AND expected_checkin_at > ${cutoff})
      )
    ORDER BY id FOR UPDATE
  `;
}

const bookingCalendarSelect = {
  id: true,
  roomId: true,
  contactName: true,
  phone: true,
  email: true,
  channel: true,
  guestCount: true,
  expectedCheckinAt: true,
  expectedCheckoutAt: true,
  status: true,
  createdAt: true,
  room: { select: { code: true, name: true } },
} as const;

export type RoomBookingCalendarRow = Prisma.RoomBookingGetPayload<{
  select: typeof bookingCalendarSelect;
}>;

/**
 * Staff calendar filters. A date range keeps every booking whose stay overlaps the range, so a
 * stay ending on the first day and one starting on the last both match. Each boundary is
 * optional, and booking stays are a single opening day long, so one business date selects that
 * day's bookings. The room and status filters narrow the same set before paging.
 */
function roomBookingCalendarWhere(
  query: RoomBookingListQuery,
): Prisma.RoomBookingWhereInput {
  const stay: Prisma.RoomBookingWhereInput = {};
  if (query.fromDate !== undefined) {
    stay.expectedCheckoutAt = { gt: vietnamMidnight(query.fromDate) };
  }
  if (query.toDate !== undefined) {
    stay.expectedCheckinAt = {
      lt: new Date(
        vietnamMidnight(query.toDate).getTime() + MILLISECONDS_PER_DAY,
      ),
    };
  }
  return {
    ...(query.roomId === undefined ? {} : { roomId: query.roomId }),
    ...(query.status === undefined ? {} : { status: query.status }),
    ...stay,
  };
}

/**
 * Counts and pages the staff calendar with the same filters, so the caller can read both inside
 * one snapshot. The booked start ascending orders the calendar, and the booking ID is the unique
 * tie-breaker that keeps every page of one snapshot disjoint and gap-free.
 */
export async function listRoomBookingCalendarPage(
  tx: Transaction,
  query: RoomBookingListQuery,
): Promise<{ rows: RoomBookingCalendarRow[]; totalItems: number }> {
  const where = roomBookingCalendarWhere(query);
  const totalItems = await tx.roomBooking.count({ where });
  const skip = pageOffset(query);
  const rows =
    skip < totalItems
      ? await tx.roomBooking.findMany({
          where,
          orderBy: [{ expectedCheckinAt: 'asc' }, { id: 'asc' }],
          skip,
          take: query.pageSize,
          select: bookingCalendarSelect,
        })
      : [];
  return { rows, totalItems };
}

/** One booking with the room it occupies, for the staff calendar detail. */
export function findRoomBookingCalendarRow(
  tx: Transaction,
  id: number,
): Promise<RoomBookingCalendarRow | null> {
  return tx.roomBooking.findUnique({
    where: { id },
    select: bookingCalendarSelect,
  });
}
