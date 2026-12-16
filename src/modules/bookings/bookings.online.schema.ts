import { z } from 'zod';
import { bookingEmail, staffAssistedBooking } from './bookings.schema.ts';
import { ROOM_BOOKING_OTP_DIGITS } from './bookings.online.constants.ts';

/** Online booking always has an email: it is the address the customer verifies. */
export { bookingEmail as verifiedBookingEmail } from './bookings.schema.ts';

export const challengeReference = z
  .string()
  .regex(/^[1-9]\d*\.[a-f0-9]{64}$/)
  .max(100);

export const verificationCode = z
  .string()
  .regex(new RegExp(String.raw`^\d{${ROOM_BOOKING_OTP_DIGITS}}$`));

/** Issues a challenge for one address; the customer sees the booking policy in the response. */
export const roomBookingChallengeRequest = z.strictObject({
  email: bookingEmail,
});

export type RoomBookingChallengeInput = z.output<typeof roomBookingChallengeRequest>;

/**
 * One online submission: the requested interval and representative contact from the assisted flow
 * plus the required verified email and the consumed code. The interval rules are shared with the
 * staff seam so both channels accept exactly the same windows.
 */
export const onlineRoomBooking = staffAssistedBooking.safeExtend({
  email: bookingEmail,
  challenge: challengeReference,
  code: verificationCode,
});

export type OnlineRoomBookingInput = z.output<typeof onlineRoomBooking>;
