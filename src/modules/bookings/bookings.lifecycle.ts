import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import type { TimeWindow } from '../../common/utils/time-interval.ts';
import type { Transaction } from '../../database/transaction.ts';
import { ROOM_BOOKING_ENTITY_TYPE } from './bookings.constants.ts';
import {
  effectiveHoldExpiry,
  holdCutoff,
  isEffectiveHold,
  readBookingPolicy,
} from './bookings.policy.ts';
import {
  cancelRoomBookingRecord,
  findRoomBookingForMaintenance,
  findRoomBookingsForMaintenance,
  listExpiredHeldBookingIdsForRoom,
  lockRoomBookings,
  noShowRoomBookingRecord,
  type MaintenanceBookingRow,
} from './bookings.repository.ts';
import { bookingCancellationReason } from './bookings.schema.ts';

/**
 * Outcome of one lifecycle transition. `applied` is false when the booking already carried the
 * target state or was not due, so a repeated request can answer with the stored result without a
 * second audit row or side effect.
 */
export type BookingTransition = {
  booking: MaintenanceBookingRow;
  applied: boolean;
};

/**
 * Locks one booking row and reads it, so every lifecycle transition evaluates its guard against
 * the committed state of that row rather than a snapshot taken before the transaction.
 */
async function lockBooking(
  tx: Transaction,
  bookingId: number,
): Promise<MaintenanceBookingRow | null> {
  await lockRoomBookings(tx, [bookingId]);
  return findRoomBookingForMaintenance(tx, bookingId);
}

/**
 * Cancels a `HELD` booking with a mandatory reason and writes `BOOKING_CANCELLED` in the same
 * transaction. A booking that is already cancelled is returned unchanged, which keeps a repeated
 * cancellation idempotent. `CHECKED_IN` is owned by the rental flow and `NO_SHOW` by hold release,
 * so neither can be cancelled here.
 */
export async function cancelHeldBooking(
  tx: Transaction,
  input: { bookingId: number; reason: string; actorId?: number },
): Promise<BookingTransition | null> {
  const reason = bookingCancellationReason.parse(input.reason);
  const booking = await lockBooking(tx, input.bookingId);
  if (!booking) return null;
  if (booking.status === 'CANCELLED') return { booking, applied: false };
  if (booking.status !== 'HELD') {
    throw new ApiError(409, 'BOOKING_NOT_CANCELLABLE');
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
  return { booking: updated, applied: true };
}

/**
 * Releases one locked, due booking row and writes its `BOOKING_HOLD_RELEASED` audit after the
 * update, in the caller transaction, so each release commits in the locked row order.
 */
async function releaseDueHeldBookingRow(
  tx: Transaction,
  booking: MaintenanceBookingRow,
  holdGraceMinutes: number,
  actorId: number | undefined,
): Promise<MaintenanceBookingRow> {
  const updated = await noShowRoomBookingRecord(tx, booking.id);
  await audit(tx, {
    employeeId: actorId,
    action: 'BOOKING_HOLD_RELEASED',
    entityType: ROOM_BOOKING_ENTITY_TYPE,
    entityKey: { id: booking.id },
    details: {
      before: { status: 'HELD' },
      after: { status: 'NO_SHOW' },
      expectedCheckinAt: booking.expectedCheckinAt.toISOString(),
      holdGraceMinutes,
      holdDeadline: effectiveHoldExpiry(booking.expectedCheckinAt, holdGraceMinutes).toISOString(),
    },
  });
  return updated;
}

/**
 * Releases every `HELD` booking in `bookingIds` whose start plus the configured hold grace has
 * elapsed, writing one `BOOKING_HOLD_RELEASED` audit per release in the caller transaction. All
 * requested rows are locked in one ordered statement before any guard is evaluated, so a batch
 * (for example the ticket 08 expiry sweep, batched by room) sees one committed state per row and a
 * repeated run applies nothing. Bookings that are not `HELD` or are still inside their grace are
 * returned with `applied: false` and are left untouched; IDs that do not exist are skipped.
 */
export async function releaseDueHeldBookings(
  tx: Transaction,
  input: { bookingIds: readonly number[]; now?: Date; holdGraceMinutes?: number; actorId?: number },
): Promise<BookingTransition[]> {
  const ids = [...new Set(input.bookingIds)];
  if (ids.length === 0) return [];

  await lockRoomBookings(tx, ids);
  const now = input.now ?? new Date();
  const grace = input.holdGraceMinutes ?? (await readBookingPolicy(tx)).holdGraceMinutes;
  const bookings = await findRoomBookingsForMaintenance(tx, ids);
  const transitions: BookingTransition[] = [];
  for (const booking of bookings) {
    // Each mutation and its audit must commit in the locked order, one row at a time.
    if (
      booking.status !== 'HELD' ||
      isEffectiveHold(booking, now, grace)
    ) {
      transitions.push({ booking, applied: false });
      continue;
    }
    const updated = await releaseDueHeldBookingRow(tx, booking, grace, input.actorId); // NOSONAR: one ordered release and audit per row inside this transaction.
    transitions.push({ booking: updated, applied: true });
  }
  return transitions;
}

/**
 * Finds and atomically releases every expired `HELD` booking on `roomId` (optionally limited to
 * stays intersecting `interval`), reusing `releaseDueHeldBookings` with the caller's `now` so
 * the status transition and `BOOKING_HOLD_RELEASED` audit match the expiry sweep.
 */
export async function releaseExpiredHeldBookingsForRoom(
  tx: Transaction,
  input: {
    roomId: number;
    now: Date;
    holdGraceMinutes?: number;
    interval?: TimeWindow;
    actorId?: number;
  },
): Promise<BookingTransition[]> {
  const grace = input.holdGraceMinutes ?? (await readBookingPolicy(tx)).holdGraceMinutes;
  const bookingIds = await listExpiredHeldBookingIdsForRoom(
    tx,
    input.roomId,
    holdCutoff(input.now, grace),
    input.interval,
  );
  if (bookingIds.length === 0) return [];
  return releaseDueHeldBookings(tx, {
    bookingIds,
    now: input.now,
    holdGraceMinutes: grace,
    actorId: input.actorId,
  });
}

/**
 * Releases one due `HELD` booking; the single-booking form of `releaseDueHeldBookings` for the
 * staff no-show action. Returns `null` when the booking does not exist.
 */
export async function releaseDueHeldBooking(
  tx: Transaction,
  input: { bookingId: number; now?: Date; actorId?: number },
): Promise<BookingTransition | null> {
  const [transition] = await releaseDueHeldBookings(tx, {
    bookingIds: [input.bookingId],
    now: input.now,
    actorId: input.actorId,
  });
  return transition ?? null;
}
