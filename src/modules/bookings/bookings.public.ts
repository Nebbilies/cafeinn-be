import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import type { Transaction } from '../../database/transaction.ts';
import { ROOM_BOOKING_ENTITY_TYPE } from './bookings.constants.ts';
import {
  cancelRoomBookingRecord,
  findRoomBookingForMaintenance,
  listUnexpiredHeldBookingRows,
  lockRoomBookings,
  type MaintenanceBookingRow,
  updateRoomBookingRoomRecord,
} from './bookings.repository.ts';
import { bookingCancellationReason } from './bookings.schema.ts';

export {
  holdCutoff,
  isEffectiveHold,
  readBookingPolicy,
  type BookingPolicy,
  type BookingHoldClock,
} from './bookings.policy.ts';

export {
  createHeldRoomBooking,
  type CreatedRoomBooking,
  type RoomBookingCreation,
} from './bookings.creation.ts';

export {
  cancelHeldBooking,
  releaseDueHeldBooking,
  releaseDueHeldBookings,
  releaseExpiredHeldBookingsForRoom,
  type BookingTransition,
} from './bookings.lifecycle.ts';

export { bookingCodeFor } from './utils/booking-code.ts';

export { ROOM_BOOKING_HASH_PREFIX } from './bookings.online.constants.ts';

export type HeldBookingMaintenanceSummary = {
  id: number;
  roomId: number;
  contactName: string;
  email: string | null;
  phone: string;
  guestCount: number;
  expectedCheckinAt: Date;
  expectedCheckoutAt: Date;
};

function toMaintenanceSummary(
  row: MaintenanceBookingRow,
): HeldBookingMaintenanceSummary {
  return {
    id: row.id,
    roomId: row.roomId,
    contactName: row.contactName,
    email: row.email,
    phone: row.phone,
    guestCount: row.guestCount,
    expectedCheckinAt: row.expectedCheckinAt,
    expectedCheckoutAt: row.expectedCheckoutAt,
  };
}

/** Lists HELD bookings that still hold their room: unexpired and inside the configured hold grace. */
export async function listUnexpiredHeldBookings(
  tx: Transaction,
  roomId: number,
  now: Date,
  holdGraceMinutes?: number,
): Promise<HeldBookingMaintenanceSummary[]> {
  const rows = await listUnexpiredHeldBookingRows(tx, roomId, now, holdGraceMinutes);
  return rows.map(toMaintenanceSummary);
}

/** Locks the requested room bookings in ascending, deduplicated ID order inside the caller transaction. */
export function lockBookings(
  tx: Transaction,
  ids: readonly number[],
): Promise<void> {
  return lockRoomBookings(tx, ids);
}

export type { MaintenanceBookingRow as BookingCheckInRow } from './bookings.repository.ts';

/**
 * Reads one booking with the fields a study-room check-in needs, without locking it. Callers
 * read the room identifier here, then lock the room before this row, matching the creation
 * lock order (room, then booking rows).
 */
export { findRoomBookingForMaintenance as findBookingForCheckIn };

/** Locks one booking row in ascending order inside the caller transaction, or null when missing. */
export async function lockBookingForCheckIn(
  tx: Transaction,
  bookingId: number,
): Promise<MaintenanceBookingRow | null> {
  await lockRoomBookings(tx, [bookingId]);
  return findRoomBookingForMaintenance(tx, bookingId);
}

/** Marks a held booking `CHECKED_IN`; the caller owns the rental insert and the audit row. */
export function markBookingCheckedIn(
  tx: Transaction,
  bookingId: number,
): Promise<{ id: number }> {
  return tx.roomBooking.update({
    where: { id: bookingId },
    data: { status: 'CHECKED_IN' },
    select: { id: true },
  });
}

/** Transfers a HELD booking to another room during maintenance and writes a RECORD_UPDATED audit. */
export async function transferHeldBookingForMaintenance(
  tx: Transaction,
  input: {
    bookingId: number;
    targetRoomId: number;
    actorId: number;
  },
): Promise<HeldBookingMaintenanceSummary> {
  const booking = await findRoomBookingForMaintenance(tx, input.bookingId);
  if (booking?.status !== 'HELD') {
    throw new ApiError(409, 'BOOKING_NOT_RESOLVABLE');
  }
  const previousRoomId = booking.roomId;
  const updated = await updateRoomBookingRoomRecord(
    tx,
    booking.id,
    input.targetRoomId,
  );
  await audit(tx, {
    employeeId: input.actorId,
    action: 'RECORD_UPDATED',
    entityType: ROOM_BOOKING_ENTITY_TYPE,
    entityKey: { id: booking.id },
    details: {
      before: { roomId: previousRoomId },
      after: { roomId: input.targetRoomId },
    },
  });
  return toMaintenanceSummary(updated);
}

/** Cancels a HELD booking during maintenance with a mandatory trimmed reason and writes BOOKING_CANCELLED. */
export async function cancelHeldBookingForMaintenance(
  tx: Transaction,
  input: {
    bookingId: number;
    reason: string;
    actorId: number;
  },
): Promise<HeldBookingMaintenanceSummary> {
  const reason = bookingCancellationReason.parse(input.reason);
  const booking = await findRoomBookingForMaintenance(tx, input.bookingId);
  if (booking?.status !== 'HELD') {
    throw new ApiError(409, 'BOOKING_NOT_RESOLVABLE');
  }
  const updated = await cancelRoomBookingRecord(tx, booking.id);
  await audit(tx, {
    employeeId: input.actorId,
    action: 'BOOKING_CANCELLED',
    entityType: ROOM_BOOKING_ENTITY_TYPE,
    entityKey: { id: booking.id },
    details: {
      before: { status: 'HELD' },
      after: { status: 'CANCELLED' },
      reason,
    },
  });
  return toMaintenanceSummary(updated);
}
