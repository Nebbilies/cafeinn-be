import { Prisma } from '../../generated/prisma/client.ts';
import { normalizePhone } from '../../common/booking-identity.ts';
import { MILLISECONDS_PER_DAY } from '../../common/constants/time.constants.ts';
import { pageOffset } from '../../common/pagination.ts';
import type { Transaction } from '../../database/transaction.ts';
import { escapeLike } from '../../common/utils/escape-like.ts';
import { vietnamMidnight, type TimeWindow } from '../../common/utils/time-interval.ts';
import {
  BOOKING_CODE_MIN_DIGITS,
  BOOKING_CODE_PREFIX,
  MIN_BOOKING_PHONE_SEARCH_DIGITS,
} from './bookings.constants.ts';
import { holdCutoff, readBookingPolicy } from './bookings.policy.ts';
import type { RoomBookingListQuery } from './bookings.schema.ts';

/** InnoDB releases this row automatically when the booking transaction ends. */
export async function lockRoomBookingCreation(tx: Transaction): Promise<void> {
  const [row] = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM room_booking_write_locks WHERE id = 1 FOR UPDATE NOWAIT
  `;
  if (row === undefined) throw new Error('The room booking write lock row is missing.');
}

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

const calendarSort = {
  'start-asc': Prisma.sql`booking.expected_checkin_at ASC, booking.id ASC`,
  'start-desc': Prisma.sql`booking.expected_checkin_at DESC, booking.id DESC`,
  'code-asc': Prisma.sql`booking.id ASC`,
  'code-desc': Prisma.sql`booking.id DESC`,
} satisfies Record<RoomBookingListQuery['sort'], Prisma.Sql>;

function calendarSearch(search: string): Prisma.Sql {
  const text = search.replaceAll(/[đĐ]/g, 'd');
  const code = Prisma.sql`CONCAT(
    ${BOOKING_CODE_PREFIX},
    LPAD(booking.id, GREATEST(${BOOKING_CODE_MIN_DIGITS}, CHAR_LENGTH(booking.id)), '0')
  )`;
  const searchableText = Prisma.sql`REPLACE(REPLACE(
    CONCAT_WS(' ', ${code}, room.code, room.name, booking.contact_name), 'đ', 'd'
  ), 'Đ', 'd') COLLATE utf8mb4_unicode_ci`;
  const matches = [Prisma.sql`${searchableText} LIKE ${`%${escapeLike(text)}%`}`];
  const digits = search.replaceAll(/[\s()+.-]/g, '');
  if (/^\d+$/.test(digits) && digits.length >= MIN_BOOKING_PHONE_SEARCH_DIGITS) {
    const canonical = normalizePhone(search)
      ?? digits.replace(/^0(?!0)/, '84').replace(/^00(?=\d{3,}$)/, '');
    const phone = Prisma.sql`REGEXP_REPLACE(booking.phone, '[^0-9]', '')`;
    for (const value of new Set([digits, canonical])) {
      matches.push(Prisma.sql`${phone} LIKE ${`%${value}%`}`);
    }
  }
  return Prisma.sql`(${Prisma.join(matches, ' OR ')})`;
}

/** Both pagination queries share the filters and the caller's RepeatableRead snapshot. */
function roomBookingCalendarFrom(query: RoomBookingListQuery): Prisma.Sql {
  const filters: Prisma.Sql[] = [];
  if (query.fromDate !== undefined) {
    filters.push(Prisma.sql`booking.expected_checkout_at > ${vietnamMidnight(query.fromDate)}`);
  }
  if (query.toDate !== undefined) {
    const end = new Date(vietnamMidnight(query.toDate).getTime() + MILLISECONDS_PER_DAY);
    filters.push(Prisma.sql`booking.expected_checkin_at < ${end}`);
  }
  if (query.roomId !== undefined) filters.push(Prisma.sql`booking.room_id = ${query.roomId}`);
  if (query.status !== undefined) filters.push(Prisma.sql`booking.status = ${query.status}`);
  if (query.search) filters.push(calendarSearch(query.search));
  const where = filters.length ? Prisma.sql`WHERE ${Prisma.join(filters, ' AND ')}` : Prisma.empty;
  return Prisma.sql`FROM room_bookings booking JOIN study_rooms room ON room.id = booking.room_id ${where}`;
}

export async function listRoomBookingCalendarPage(
  tx: Transaction,
  query: RoomBookingListQuery,
): Promise<{ rows: RoomBookingCalendarRow[]; totalItems: number }> {
  const from = roomBookingCalendarFrom(query);
  const [count] = await tx.$queryRaw<{ total: bigint }[]>`SELECT COUNT(*) AS total ${from}`;
  const totalItems = Number(count?.total ?? 0);
  const skip = pageOffset(query);
  if (skip >= totalItems) return { rows: [], totalItems };

  const page = await tx.$queryRaw<{ id: number }[]>`
    SELECT booking.id ${from} ORDER BY ${calendarSort[query.sort]}
    LIMIT ${query.pageSize} OFFSET ${skip}
  `;
  const ids = page.map(({ id }) => Number(id));
  const rows = await tx.roomBooking.findMany({
    where: { id: { in: ids } },
    select: bookingCalendarSelect,
  });
  const byId = new Map(rows.map((row) => [row.id, row]));
  return { rows: ids.flatMap((id) => byId.get(id) ?? []), totalItems };
}

export function findRoomBookingCalendarRow(
  tx: Transaction,
  id: number,
): Promise<RoomBookingCalendarRow | null> {
  return tx.roomBooking.findUnique({
    where: { id },
    select: bookingCalendarSelect,
  });
}
