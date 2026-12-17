import { z } from 'zod';
import { resourceIdValue } from '../../common/schemas/resource-id.schema.ts';
import { BOOKING_CODE_PATTERN } from './bookings.constants.ts';
import { bookingIdFromCode } from './utils/booking-code.ts';
import {
  challengeReference,
  verificationCode,
  verifiedBookingEmail,
} from './bookings.online.schema.ts';

/**
 * A verified email proves ownership by exchanging its one-time code for a management token. The
 * submitted proof is the same challenge and code pair the online creation flow consumes, so a
 * code issued for a booking is never valid for management once used, and vice versa.
 */
export const roomBookingManagementConfirmation = z.strictObject({
  email: verifiedBookingEmail,
  challenge: challengeReference,
  code: verificationCode,
});

export type RoomBookingManagementConfirmation = z.output<
  typeof roomBookingManagementConfirmation
>;

/** A canonical `DP###` reference only; the padded variants the server never emits are refused. */
const bookingCodeInput = z
  .string()
  .max(20)
  .regex(BOOKING_CODE_PATTERN)
  .refine(
    (code) => bookingIdFromCode(code) !== null,
    'Use the booking reference shown on the receipt.',
  );

/**
 * One self-service cancellation addressed by either the derived booking code or the booking ID.
 * Exactly one selector is allowed, so a request cannot disagree with itself.
 */
export const roomBookingCancellation = z.union([
  z.strictObject({ bookingCode: bookingCodeInput }),
  z.strictObject({ bookingId: resourceIdValue }),
]);

export type RoomBookingCancellation = z.output<typeof roomBookingCancellation>;
