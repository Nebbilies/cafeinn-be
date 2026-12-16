import type { Transaction } from '../../database/transaction.ts';
import { Prisma } from '../../generated/prisma/client.ts';

/**
 * The public shape of one booking: no representative contact, because a customer-facing view
 * never exposes guest data. The room reference and stay are enough to identify the reservation.
 */
const customerBookingSelect = {
  id: true,
  roomId: true,
  guestCount: true,
  status: true,
  expectedCheckinAt: true,
  expectedCheckoutAt: true,
  createdAt: true,
  room: { select: { code: true, name: true } },
} as const;

export type CustomerRoomBookingRow = Prisma.RoomBookingGetPayload<{
  select: typeof customerBookingSelect;
}>;

/**
 * Every booking the verified address represents, ordered by booked start with the booking ID as
 * the unique tie-breaker. Rows that store an older spelling of the address are not included,
 * because they cannot prove ownership of that spelling.
 */
export function listCustomerRoomBookingRows(
  tx: Transaction,
  email: string,
): Promise<CustomerRoomBookingRow[]> {
  return tx.roomBooking.findMany({
    where: { email },
    orderBy: [{ expectedCheckinAt: 'asc' }, { id: 'asc' }],
    select: customerBookingSelect,
  });
}

/**
 * Locks one booking that belongs to the verified address. A booking owned by another address is
 * indistinguishable from a missing one: both return `null`. The row lock serializes a repeated
 * cancellation with the first one, so only one transaction observes `HELD` and writes the audit.
 */
export async function lockCustomerRoomBookingRow(
  tx: Transaction,
  input: { bookingId: number; email: string },
): Promise<CustomerRoomBookingRow | null> {
  const [row] = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM room_bookings
    WHERE id = ${input.bookingId} AND email = ${input.email}
    FOR UPDATE
  `;
  if (!row) return null;
  return tx.roomBooking.findUnique({
    where: { id: Number(row.id) },
    select: customerBookingSelect,
  });
}

export function cancelCustomerRoomBookingRecord(
  tx: Transaction,
  id: number,
): Promise<CustomerRoomBookingRow> {
  return tx.roomBooking.update({
    where: { id },
    data: { status: 'CANCELLED' },
    select: customerBookingSelect,
  });
}
