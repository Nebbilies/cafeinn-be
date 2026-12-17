import { ApiError } from '../../common/api-error.ts';
import { MAX_UNSIGNED_SMALLINT } from '../../common/constants/database-limits.constants.ts';
import { MILLISECONDS_PER_MINUTE } from '../../common/constants/time.constants.ts';
import type { Transaction } from '../../database/transaction.ts';
import type { RoomBookingStatus } from '../../generated/prisma/enums.ts';
import {
  BOOKING_CANCELLATION_DEADLINE_SETTING_KEY,
  BOOKING_HOLD_GRACE_SETTING_KEY,
  type BookingStaffAction,
  DEFAULT_BOOKING_CANCELLATION_DEADLINE_MINUTES,
  DEFAULT_BOOKING_HOLD_GRACE_MINUTES,
} from './bookings.constants.ts';

/** Validated booking policy values, in minutes. */
export type BookingPolicy = {
  /** Minutes before the booked start when customer self-cancellation closes. */
  cancellationDeadlineMinutes: number;
  /** Minutes after the booked start when the hold stops blocking its room. */
  holdGraceMinutes: number;
};

export type BookingHoldClock = { now: Date; holdGraceMinutes: number };

export const DEFAULT_BOOKING_POLICY: BookingPolicy = {
  cancellationDeadlineMinutes: DEFAULT_BOOKING_CANCELLATION_DEADLINE_MINUTES,
  holdGraceMinutes: DEFAULT_BOOKING_HOLD_GRACE_MINUTES,
};

const NON_NEGATIVE_UINT16_PATTERN = /^(?:0|[1-9]\d{0,4})$/;

/**
 * Parses one stored policy value as whole minutes. Zero is meaningful: it expires the hold at the
 * booked start and closes self-cancellation at the booked start. A value that cannot be read fails
 * loudly with 500 BOOKING_POLICY_INVALID instead of silently falling back, because a corrupted
 * policy must not change whether a room is blocked.
 */
export function parseBookingPolicyMinutes(raw: string): number {
  const trimmed = raw.trim();
  const value = Number(trimmed);
  if (
    !NON_NEGATIVE_UINT16_PATTERN.test(trimmed) ||
    value > MAX_UNSIGNED_SMALLINT
  ) {
    throw new ApiError(500, 'BOOKING_POLICY_INVALID');
  }
  return value;
}

/** Resolves each stored policy value on its own, falling back to the documented default. */
export function resolveBookingPolicy(values: {
  cancellationDeadlineValue: string | null;
  holdGraceValue: string | null;
}): BookingPolicy {
  return {
    cancellationDeadlineMinutes:
      values.cancellationDeadlineValue === null
        ? DEFAULT_BOOKING_POLICY.cancellationDeadlineMinutes
        : parseBookingPolicyMinutes(values.cancellationDeadlineValue),
    holdGraceMinutes:
      values.holdGraceValue === null
        ? DEFAULT_BOOKING_POLICY.holdGraceMinutes
        : parseBookingPolicyMinutes(values.holdGraceValue),
  };
}

/**
 * Reads the effective booking policy inside the caller transaction. Keys are matched exactly, so
 * a stored key that only the database collation equates to a policy key is not read as one.
 */
export async function readBookingPolicy(tx: Transaction): Promise<BookingPolicy> {
  const rows = await tx.systemSetting.findMany({
    where: {
      key: {
        in: [
          BOOKING_CANCELLATION_DEADLINE_SETTING_KEY,
          BOOKING_HOLD_GRACE_SETTING_KEY,
        ],
      },
    },
    select: { key: true, value: true },
  });
  const values = new Map(rows.map((row) => [row.key, row.value]));
  return resolveBookingPolicy({
    cancellationDeadlineValue:
      values.get(BOOKING_CANCELLATION_DEADLINE_SETTING_KEY) ?? null,
    holdGraceValue: values.get(BOOKING_HOLD_GRACE_SETTING_KEY) ?? null,
  });
}

/**
 * The instant customer self-cancellation closes for a booking that starts at `expectedCheckinAt`.
 * The boundary is exclusive: a request at or after this instant is refused.
 */
export function cancellationDeadline(
  expectedCheckinAt: Date,
  cancellationDeadlineMinutes: number,
): Date {
  return new Date(
    expectedCheckinAt.getTime() -
      cancellationDeadlineMinutes * MILLISECONDS_PER_MINUTE,
  );
}

/** The instant a hold starting at `expectedCheckinAt` stops blocking its room. */
export function effectiveHoldExpiry(
  expectedCheckinAt: Date,
  holdGraceMinutes: number,
): Date {
  return new Date(
    expectedCheckinAt.getTime() + holdGraceMinutes * MILLISECONDS_PER_MINUTE,
  );
}

/**
 * The lower bound of the SQL predicate `expectedCheckinAt > cutoff(now)`: a hold is still
 * effective while its start plus the grace lies in the future.
 */
export function holdCutoff(now: Date, holdGraceMinutes: number): Date {
  return new Date(now.getTime() - holdGraceMinutes * MILLISECONDS_PER_MINUTE);
}

/**
 * A held booking blocks its room until the booked start plus the configured hold grace. The grace
 * elapses exactly at that instant, so an equal start boundary no longer blocks. Checked-in,
 * cancelled, and no-show bookings are owned by their own flows and never count as holds here.
 */
export function isEffectiveHold(
  booking: { status: RoomBookingStatus; expectedCheckinAt: Date },
  now: Date,
  holdGraceMinutes: number,
): boolean {
  return (
    booking.status === 'HELD' &&
    effectiveHoldExpiry(booking.expectedCheckinAt, holdGraceMinutes) > now
  );
}

/**
 * The staff actions the server would accept for one booking right now. A `HELD` booking can always
 * be cancelled; marking it no-show unlocks only once its start plus the configured grace has
 * elapsed. Checked-in, cancelled, and no-show bookings are settled by their own flow, so they offer
 * no action at all.
 */
export function allowedBookingActions(
  booking: { status: RoomBookingStatus; expectedCheckinAt: Date },
  now: Date,
  holdGraceMinutes: number,
): BookingStaffAction[] {
  if (booking.status !== 'HELD') return [];
  if (isEffectiveHold(booking, now, holdGraceMinutes)) return ['CANCEL'];
  return ['CANCEL', 'MARK_NO_SHOW'];
}
