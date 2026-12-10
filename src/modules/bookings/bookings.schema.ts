import { z } from 'zod';
import { MAX_BOOKING_CANCELLATION_REASON_LENGTH } from './bookings.constants.ts';

export const maintenanceCancellationReason = z
  .string()
  .trim()
  .min(1)
  .max(MAX_BOOKING_CANCELLATION_REASON_LENGTH);

/** Inclusive window overlap: an interval ending at windowStart or starting at windowEnd overlaps. */
export function overlapsInclusiveWindow(
  intervalStart: Date,
  intervalEnd: Date,
  windowStart: Date,
  windowEnd: Date,
): boolean {
  return (
    intervalStart.getTime() <= windowEnd.getTime() &&
    intervalEnd.getTime() >= windowStart.getTime()
  );
}
