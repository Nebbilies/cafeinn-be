import { transaction } from '../../database/transaction.ts';
import { lockRooms } from '../rooms/rooms.public.ts';
import {
  HOLD_EXPIRY_SWEEP_LIMIT,
  HOLD_EXPIRY_SWEEP_POLL_MS,
} from './bookings.constants.ts';
import { releaseDueHeldBookings } from './bookings.lifecycle.ts';
import { listDueHeldBookingRows } from './bookings.repository.ts';
import { bookingTransaction } from './bookings.transaction.ts';

/** Groups due holds by room, keeping the ascending room order of the read that produced them. */
function groupDueHoldsByRoom(
  rows: readonly { id: number; roomId: number }[],
): Map<number, number[]> {
  const groups = new Map<number, number[]>();
  for (const row of rows) {
    const bookingIds = groups.get(row.roomId);
    if (bookingIds) bookingIds.push(row.id);
    else groups.set(row.roomId, [row.id]);
  }
  return groups;
}

/**
 * Releases the due holds of one room in their own transaction. The room row is locked before the
 * bookings, the same order booking creation takes, so a release never interleaves with a booking
 * write for that room.
 */
function releaseRoomBatch(
  roomId: number,
  bookingIds: readonly number[],
  now: Date,
): Promise<number> {
  return bookingTransaction(async (tx) => {
    await lockRooms(tx, [roomId]);
    const transitions = await releaseDueHeldBookings(tx, { bookingIds, now });
    return transitions.filter((transition) => transition.applied).length;
  });
}

/**
 * One sweep pass: converts every due `HELD` booking to `NO_SHOW`, which frees its interval, and
 * returns how many it released.
 *
 * The due set is read first, then released room by room, one transaction per room, so a backlog
 * never holds several room locks at once. `releaseDueHeldBookings` re-evaluates the deadline under
 * the booking locks, so:
 *
 * - a hold that was checked in, cancelled, or settled between the read and the write is skipped;
 * - a hold still inside its grace is skipped rather than released;
 * - a repeated pass applies nothing, because a settled row is never `HELD`.
 *
 * Each release writes exactly one `BOOKING_HOLD_RELEASED` audit row in the same transaction. The
 * pass never touches a checked-in stay, an active rental, a cancellation, or a `NO_SHOW` row.
 *
 * A room batch that fails does not starve the batches after it: the failure is counted and raised
 * once the rest of the due set has been attempted, so the next pass retries only that room.
 */
export async function releaseExpiredRoomBookings(
  now: Date = new Date(),
): Promise<number> {
  const due = await transaction((tx) =>
    listDueHeldBookingRows(tx, now, HOLD_EXPIRY_SWEEP_LIMIT),
  );
  let released = 0;
  let failedRooms = 0;
  for (const [roomId, bookingIds] of groupDueHoldsByRoom(due)) {
    try {
      released += await releaseRoomBatch(roomId, bookingIds, now); // NOSONAR: one room batch per transaction, in ascending room order.
    } catch {
      failedRooms += 1;
    }
  }
  if (failedRooms > 0) {
    throw new Error(
      `The hold expiry sweep failed for ${failedRooms} room batch(es).`,
    );
  }
  return released;
}

/** Optional cadence and pass overrides; production uses the module defaults. */
export type HoldExpirySweepOptions = {
  /** Releases every due hold. Injected only so the offline suite can observe the cadence. */
  sweep?: () => Promise<number>;
  /** Delay between passes. */
  intervalMs?: number;
};

/** The one in-flight pass, if any; a tick that arrives meanwhile is skipped, never queued. */
type HoldExpirySweepState = { pass?: Promise<number> };

/** Starts a pass unless one is already running, and reports a failure without stopping the cadence. */
function poll(
  state: HoldExpirySweepState,
  sweep: () => Promise<number>,
  onFailure: () => void,
): void {
  state.pass ??= sweep()
    .catch(() => {
      onFailure();
      return 0;
    })
    .finally(() => {
      state.pass = undefined;
    });
}

/**
 * Starts the periodic hold expiry sweep and returns the stop function the shutdown path awaits.
 *
 * The first pass runs immediately, so holds that expired while the process was down are released
 * on start. A pass still in flight is never overlapped: ticks that arrive meanwhile are skipped
 * instead of queued. A failed pass is reported and the cadence keeps running, because one database
 * hiccup must not stop later releases. Stopping clears the cadence and resolves once the in-flight
 * pass has settled, so shutdown leaves no detached write behind.
 */
export function startHoldExpirySweep(
  onFailure: () => void,
  options: HoldExpirySweepOptions = {},
): () => Promise<void> {
  const state: HoldExpirySweepState = {};
  const sweep = options.sweep ?? releaseExpiredRoomBookings;

  const timer = setInterval(
    () => poll(state, sweep, onFailure),
    options.intervalMs ?? HOLD_EXPIRY_SWEEP_POLL_MS,
  );
  timer.unref();
  poll(state, sweep, onFailure);
  return async () => {
    clearInterval(timer);
    await state.pass;
  };
}