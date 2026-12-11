import { Prisma } from '../../generated/prisma/client.ts';
import type { Transaction } from '../../database/transaction.ts';
import type { TimeWindow } from '../../common/utils/time-interval.ts';

const maintenanceBookingSelect = {
  id: true,
  roomId: true,
  contactName: true,
  email: true,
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

export function listOverlappingHeldBookingRows(
  tx: Transaction,
  roomId: number,
  window: TimeWindow,
): Promise<MaintenanceBookingRow[]> {
  return tx.roomBooking.findMany({
    where: {
      roomId,
      status: 'HELD',
      expectedCheckinAt: { lte: window.end },
      expectedCheckoutAt: { gte: window.start },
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
