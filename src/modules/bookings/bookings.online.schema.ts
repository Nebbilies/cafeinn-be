import { z } from 'zod';
import { MAX_BOOKING_EMAIL_LENGTH } from './bookings.constants.ts';
import { staffAssistedBooking } from './bookings.schema.ts';
import { ROOM_BOOKING_OTP_DIGITS } from './bookings.online.constants.ts';

/** Online booking always has an email: it is the address the customer verifies. */
export const verifiedBookingEmail = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email().max(MAX_BOOKING_EMAIL_LENGTH));

export const challengeReference = z
  .string()
  .regex(/^[1-9]\d*\.[a-f0-9]{64}$/)
  .max(100);

export const verificationCode = z
  .string()
  .regex(new RegExp(`^\\d{${ROOM_BOOKING_OTP_DIGITS}}$`));

/** Issues a challenge for one address; the customer sees the booking policy in the response. */
export const roomBookingChallengeRequest = z.strictObject({
  email: verifiedBookingEmail,
});

export type RoomBookingChallengeInput = z.output<typeof roomBookingChallengeRequest>;

/**
 * One online submission: the requested interval and representative contact from the assisted flow
 * plus the required verified email and the consumed code. The interval rules are shared with the
 * staff seam so both channels accept exactly the same windows.
 */
export const onlineRoomBooking = staffAssistedBooking.safeExtend({
  email: verifiedBookingEmail,
  challenge: challengeReference,
  code: verificationCode,
});

export type OnlineRoomBookingInput = z.output<typeof onlineRoomBooking>;
