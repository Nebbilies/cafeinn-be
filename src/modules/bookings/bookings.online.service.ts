import { ApiError } from '../../common/api-error.ts';
import { normalizeEmail } from '../../common/booking-identity.ts';
import { VIETNAM_OFFSET_MS } from '../../common/constants/time.constants.ts';
import { createLogger, resolveLogLevel } from '../../common/logger.ts';
import { vietnamDate } from '../../common/utils/time-interval.ts';
import type { Transaction } from '../../database/transaction.ts';
import { sendMail } from '../notifications/mail.service.ts';
import { safeMailError } from '../notifications/utils/mail-outcome.ts';
import {
  addVietnamDays,
  roomWindowInterval,
} from '../rooms/rooms.public.ts';
import { bookingCodeFor, ROOM_BOOKING_ESTIMATE_NOTE } from './bookings.constants.ts';
import { createHeldRoomBooking, type CreatedRoomBooking } from './bookings.creation.ts';
import {
  cancellationDeadline,
  effectiveHoldExpiry,
  readBookingPolicy,
  type BookingPolicy,
} from './bookings.policy.ts';
import {
  onlineRoomBookingView,
  type OnlineRoomBookingView,
} from './bookings.presenter.ts';
import { bookingTransaction } from './bookings.transaction.ts';
import {
  ROOM_BOOKING_OTP_ATTEMPTS,
  ROOM_BOOKING_OTP_COOLDOWN_MS,
  ROOM_BOOKING_OTP_DURATION_MINUTES,
  ROOM_BOOKING_OTP_DURATION_MS,
  type RoomBookingCodeOutcome,
  type RoomBookingDeliveryStatus,
} from './bookings.online.constants.ts';
import {
  consumeRoomBookingChallenge,
  createRoomBookingChallenge,
  failRoomBookingChallenge,
  lockLatestRoomBookingChallenge,
  lockRoomBookingChallenge,
} from './bookings.online.repository.ts';
import type {
  OnlineRoomBookingInput,
  RoomBookingChallengeInput,
} from './bookings.online.schema.ts';
import {
  generateRoomBookingCode,
  roomBookingChallengeId,
  roomBookingChallengeReference,
  roomBookingCodeMatches,
  roomBookingSecret,
  storedRoomBookingCodeHash,
} from './bookings.online.verification.ts';

export type RoomBookingMailer = typeof sendMail;
type RoomBookingLogger = Pick<ReturnType<typeof createLogger>, 'warn'>;

let defaultLogger: RoomBookingLogger | undefined;

function logger(loggerOverride?: RoomBookingLogger): RoomBookingLogger {
  defaultLogger ??= createLogger(resolveLogLevel());
  return loggerOverride ?? defaultLogger;
}

/** Conditions a customer sees before confirming, alongside the challenge expiry. */
export type RoomBookingConditions = {
  holdGraceMinutes: number;
  cancellationDeadlineMinutes: number;
};

/** Issued challenge plus the active booking policy; the code itself only travels by email. */
export type RoomBookingChallengeView = {
  challenge: string;
  expiresAt: string;
  conditions: RoomBookingConditions;
};

/** Created booking plus the delivery result of its confirmation email. */
export type RoomBookingReceipt = {
  booking: OnlineRoomBookingView;
  deliveryStatus: RoomBookingDeliveryStatus;
};

function vietnamStamp(instant: Date): string {
  return new Date(instant.getTime() + VIETNAM_OFFSET_MS)
    .toISOString()
    .slice(0, 16)
    .replace('T', ' ');
}

/**
 * Issues one room-scoped email challenge. The code is six digits, hashed with the room HMAC
 * domain, expiring, attempt-limited, and rate-limited per recipient by a one-minute cooldown.
 * A mail failure never fails the request: the customer can resend after the cooldown.
 */
export async function requestRoomBookingChallenge(
  input: RoomBookingChallengeInput,
  mailer: RoomBookingMailer = sendMail,
  loggerOverride?: RoomBookingLogger,
): Promise<RoomBookingChallengeView> {
  const secret = roomBookingSecret();
  const email = normalizeEmail(input.email);
  if (email === null) throw new ApiError(400, 'INVALID_INPUT');
  const code = generateRoomBookingCode();

  const issued = await bookingTransaction(async (tx) => {
    const previous = await lockLatestRoomBookingChallenge(tx, email);
    const now = new Date();
    if (
      previous !== null &&
      now.getTime() - previous.createdAt.getTime() < ROOM_BOOKING_OTP_COOLDOWN_MS
    ) {
      throw new ApiError(429, 'RATE_LIMITED');
    }
    // Reading the policy before writing the challenge keeps a corrupted policy from sending a
    // code for conditions the customer could never be shown.
    const policy = await readBookingPolicy(tx);
    const expiresAt = new Date(now.getTime() + ROOM_BOOKING_OTP_DURATION_MS);
    const created = await createRoomBookingChallenge(tx, {
      email,
      codeHash: storedRoomBookingCodeHash(secret, email, code),
      now,
      expiresAt,
    });
    return { id: created.id, expiresAt, policy };
  }, 'RepeatableRead');

  try {
    await mailer({
      to: email,
      subject: 'CafeInn · Mã xác thực đặt phòng học',
      text:
        `Mã xác thực CafeInn: ${code}. Mã có hiệu lực trong ` +
        `${ROOM_BOOKING_OTP_DURATION_MINUTES} phút.`,
    });
  } catch (error) {
    logger(loggerOverride).warn(
      { challengeId: issued.id, error: safeMailError(error) },
      'Unable to send study-room booking verification email.',
    );
  }

  return {
    challenge: roomBookingChallengeReference(secret, issued.id),
    expiresAt: issued.expiresAt.toISOString(),
    conditions: {
      holdGraceMinutes: issued.policy.holdGraceMinutes,
      cancellationDeadlineMinutes: issued.policy.cancellationDeadlineMinutes,
    },
  };
}

/**
 * Consumes one submitted proof inside the caller transaction. Locking the row serializes
 * concurrent submissions of the same code; a wrong guess is counted, an unusable code is refused,
 * and only a verified code is closed so a replay reads as expired.
 */
export async function consumeRoomBookingCode(
  tx: Transaction,
  input: { challenge: string; code: string; email: string },
): Promise<RoomBookingCodeOutcome> {
  const secret = roomBookingSecret();
  const id = roomBookingChallengeId(secret, input.challenge);
  if (id === null) return 'INVALID';
  const row = await lockRoomBookingChallenge(tx, id);
  const email = normalizeEmail(input.email);
  if (row?.recipientEmail !== email) return 'INVALID';
  const now = new Date();
  if (row.expiresAt <= now) return 'EXPIRED';
  if (row.failedAttempts >= ROOM_BOOKING_OTP_ATTEMPTS) return 'INVALID';
  if (!roomBookingCodeMatches(row.codeHash, secret, email, input.code)) {
    await failRoomBookingChallenge(tx, row.id);
    return 'INVALID';
  }
  await consumeRoomBookingChallenge(tx, row.id, now);
  return 'VERIFIED';
}

export function verificationError(outcome: RoomBookingCodeOutcome): ApiError {
  return outcome === 'EXPIRED'
    ? new ApiError(400, 'VERIFICATION_EXPIRED')
    : new ApiError(400, 'VERIFICATION_INVALID');
}

function confirmationText(
  { booking, room, estimate }: CreatedRoomBooking,
  policy: BookingPolicy,
): string {
  const holdExpiry = effectiveHoldExpiry(
    booking.expectedCheckinAt,
    policy.holdGraceMinutes,
  );
  const selfCancellationDeadline = cancellationDeadline(
    booking.expectedCheckinAt,
    policy.cancellationDeadlineMinutes,
  );
  return [
    'Đặt phòng học CafeInn đã được giữ chỗ.',
    `Mã đặt chỗ: ${bookingCodeFor(booking.id)}`,
    `Phòng: ${room.name} (${room.code})`,
    `Từ: ${vietnamStamp(booking.expectedCheckinAt)} đến ${vietnamStamp(booking.expectedCheckoutAt)} (Asia/Ho_Chi_Minh)`,
    `Phòng được giữ đến ${vietnamStamp(holdExpiry)} (${policy.holdGraceMinutes} phút sau giờ bắt đầu).`,
    `Hủy trước ${vietnamStamp(selfCancellationDeadline)} (${policy.cancellationDeadlineMinutes} phút trước giờ bắt đầu).`,
    `Giá ước tính: ${estimate.amount} VND cho ${estimate.billableMinutes} phút.`,
    ROOM_BOOKING_ESTIMATE_NOTE,
  ].join('\n');
}

/**
 * Sends the confirmation after the booking transaction has committed. A send failure is logged
 * with no customer data and reported as `FAILED`; the booking stays `HELD` either way.
 */
export async function sendRoomBookingConfirmation(
  input: { created: CreatedRoomBooking; email: string; policy: BookingPolicy },
  mailer: RoomBookingMailer = sendMail,
  loggerOverride?: RoomBookingLogger,
): Promise<RoomBookingDeliveryStatus> {
  const { created, email, policy } = input;
  try {
    await mailer({
      to: email,
      subject: `CafeInn · Xác nhận đặt phòng học ${bookingCodeFor(created.booking.id)}`,
      text: confirmationText(created, policy),
    });
    return 'SENT';
  } catch (error) {
    logger(loggerOverride).warn(
      { bookingId: created.booking.id, error: safeMailError(error) },
      'Unable to send study-room booking confirmation email.',
    );
    return 'FAILED';
  }
}

/**
 * The public availability calendar advertises the booking window as Asia/Ho_Chi_Minh dates from
 * today through `bookingHorizonDays - 1` days ahead; online creation refuses anything later
 * before touching storage, so the last bookable day stays the same across both endpoints.
 */
function assertWithinBookingHorizon(date: string, bookingHorizonDays: number): void {
  const lastBookableDate = addVietnamDays(
    vietnamDate(new Date()),
    bookingHorizonDays - 1,
  );
  if (date > lastBookableDate) throw new ApiError(400, 'INVALID_INPUT');
}

/**
 * Creates one online study-room booking. The verified code is consumed in the same transaction
 * that locks the room and the guest identity, so a refused creation rolls the consumption back and
 * leaves the code usable. The confirmation email is sent only after commit.
 */
export async function createOnlineRoomBooking(
  input: OnlineRoomBookingInput,
  bookingHorizonDays: number,
  mailer: RoomBookingMailer = sendMail,
  loggerOverride?: RoomBookingLogger,
): Promise<RoomBookingReceipt> {
  assertWithinBookingHorizon(input.date, bookingHorizonDays);
  const interval = roomWindowInterval(input.date, input.startTime, input.endTime);
  const email = normalizeEmail(input.email);
  const outcome = await bookingTransaction(async (tx) => {
    const verification = await consumeRoomBookingCode(tx, {
      challenge: input.challenge,
      code: input.code,
      email: input.email,
    });
    if (verification !== 'VERIFIED') return { verified: false as const, verification };
    const created = await createHeldRoomBooking(tx, {
      roomId: input.roomId,
      contactName: input.contactName,
      phone: input.phone,
      email: input.email,
      guestCount: input.guestCount,
      channel: 'ONLINE',
      interval,
    });
    return { verified: true as const, created };
  });
  if (!outcome.verified) throw verificationError(outcome.verification);
  const deliveryStatus = await sendRoomBookingConfirmation(
    {
      created: outcome.created,
      email: email ?? input.email,
      policy: outcome.created.policy,
    },
    mailer,
    loggerOverride,
  );
  return {
    booking: onlineRoomBookingView(outcome.created, outcome.created.policy),
    deliveryStatus,
  };
}
