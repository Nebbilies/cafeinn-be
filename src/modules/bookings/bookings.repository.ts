import { Prisma } from '../../generated/prisma/client.ts';
import type { Transaction } from '../../database/transaction.ts';
import type { TimeWindow } from '../../common/utils/time-interval.ts';
import { holdCutoff, readBookingPolicy } from './bookings.policy.ts';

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

export function findRoomBookingForMaintenance(
  tx: Transaction,
  id: number,
): Promise<MaintenanceBookingRow | null> {
  return tx.roomBooking.findUnique({
    where: { id },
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
 * checked-in stay, in any room. Expired holds, cancelled, and no-show bookings never count.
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
      AND (status = 'CHECKED_IN' OR (status = 'HELD' AND expected_checkin_at > ${cutoff}))
    ORDER BY id FOR UPDATE
  `;
}
