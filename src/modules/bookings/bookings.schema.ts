import { z } from 'zod';
import { MAX_BOOKING_CANCELLATION_REASON_LENGTH } from './bookings.constants.ts';

export const maintenanceCancellationReason = z
  .string()
  .trim()
  .min(1)
  .max(MAX_BOOKING_CANCELLATION_REASON_LENGTH);
