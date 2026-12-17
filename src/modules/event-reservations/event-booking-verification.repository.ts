import type { Transaction } from "../../database/transaction.ts";
import { ROOM_BOOKING_HASH_PREFIX } from "../bookings/bookings.public.ts";

/** LIKE pattern that matches only rows written by the room booking flow. */
const ROOM_BOOKING_HASH_PATTERN = ROOM_BOOKING_HASH_PREFIX + '%';

/**
 * Locks the recipient's latest event booking challenge so the cooldown read cannot race another
 * issuance. Room booking challenges share `verification_codes` and tag their hashes with the room
 * domain prefix, so they are excluded: a room challenge must not start an event cooldown.
 */
export async function lockLatestChallenge(tx: Transaction, email: string) {
  const [row] = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM verification_codes
    WHERE recipient_email = ${email} AND purpose = 'EMAIL_VERIFICATION'
      AND code_hash NOT LIKE ${ROOM_BOOKING_HASH_PATTERN}
    ORDER BY id DESC LIMIT 1 FOR UPDATE
  `;
  return row ? tx.verificationCode.findUnique({ where: { id: row.id } }) : null;
}

export function createChallenge(tx: Transaction, email: string, hash: string, now: Date, expiresAt: Date) {
  return tx.verificationCode.create({
    data: { recipientEmail: email, purpose: "EMAIL_VERIFICATION", codeHash: hash, createdAt: now, expiresAt },
    select: { id: true },
  });
}

export async function lockChallenge(tx: Transaction, id: number) {
  const [row] = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM verification_codes WHERE id = ${id} AND purpose = 'EMAIL_VERIFICATION' FOR UPDATE
  `;
  return row ? tx.verificationCode.findUnique({ where: { id: row.id } }) : null;
}

export function failChallenge(tx: Transaction, id: number) {
  return tx.verificationCode.update({ where: { id }, data: { failedAttempts: { increment: 1 } } });
}

export function expireChallenge(tx: Transaction, id: number, now: Date) {
  return tx.verificationCode.update({ where: { id }, data: { expiresAt: now } });
}
