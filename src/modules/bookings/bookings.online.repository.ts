import type { Transaction } from '../../database/transaction.ts';
import { ROOM_BOOKING_HASH_PREFIX } from './bookings.online.constants.ts';

/** LIKE pattern that matches only rows written by the room booking flow. */
const ROOM_BOOKING_HASH_PATTERN = ROOM_BOOKING_HASH_PREFIX + '%';

const challengeSelect = {
  id: true,
  recipientEmail: true,
  codeHash: true,
  expiresAt: true,
  failedAttempts: true,
  createdAt: true,
} as const;

export type RoomBookingChallengeRow = {
  id: number;
  recipientEmail: string;
  codeHash: string;
  expiresAt: Date;
  failedAttempts: number;
  createdAt: Date;
};

/**
 * Locks the recipient's latest room booking challenge so the cooldown read cannot race another
 * issuance. Room-scoped rows only: an event booking challenge for the same address is invisible.
 */
export async function lockLatestRoomBookingChallenge(
  tx: Transaction,
  email: string,
): Promise<RoomBookingChallengeRow | null> {
  const [row] = await tx.$queryRaw<{ id: number | bigint }[]>`
    SELECT id FROM verification_codes
    WHERE recipient_email = ${email}
      AND purpose = 'EMAIL_VERIFICATION'
      AND code_hash LIKE ${ROOM_BOOKING_HASH_PATTERN}
    ORDER BY id DESC LIMIT 1 FOR UPDATE
  `;
  if (!row) return null;
  return tx.verificationCode.findUnique({
    where: { id: Number(row.id) },
    select: challengeSelect,
  });
}

export function createRoomBookingChallenge(
  tx: Transaction,
  input: { email: string; codeHash: string; now: Date; expiresAt: Date },
): Promise<{ id: number }> {
  return tx.verificationCode.create({
    data: {
      recipientEmail: input.email,
      purpose: 'EMAIL_VERIFICATION',
      codeHash: input.codeHash,
      createdAt: input.now,
      expiresAt: input.expiresAt,
    },
    select: { id: true },
  });
}

/** Locks one room-scoped challenge for consumption; another flow's row never matches. */
export async function lockRoomBookingChallenge(
  tx: Transaction,
  id: number,
): Promise<RoomBookingChallengeRow | null> {
  const [row] = await tx.$queryRaw<{ id: number | bigint }[]>`
    SELECT id FROM verification_codes
    WHERE id = ${id}
      AND purpose = 'EMAIL_VERIFICATION'
      AND code_hash LIKE ${ROOM_BOOKING_HASH_PATTERN}
    FOR UPDATE
  `;
  if (!row) return null;
  return tx.verificationCode.findUnique({
    where: { id: Number(row.id) },
    select: challengeSelect,
  });
}

export async function failRoomBookingChallenge(
  tx: Transaction,
  id: number,
): Promise<void> {
  await tx.verificationCode.update({
    where: { id },
    data: { failedAttempts: { increment: 1 } },
  });
}

/** Consumes the challenge by closing its expiry; a replay is then refused as expired. */
export async function consumeRoomBookingChallenge(
  tx: Transaction,
  id: number,
  now: Date,
): Promise<void> {
  await tx.verificationCode.update({
    where: { id },
    data: { expiresAt: now },
  });
}
