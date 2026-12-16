import { createHmac, randomInt, timingSafeEqual } from 'node:crypto';
import { ApiError } from '../../common/api-error.ts';
import { normalizeEmail } from '../../common/booking-identity.ts';
import { resourceIdValue } from '../../common/schemas/resource-id.schema.ts';
import { readEnvironment } from '../../config/env.ts';
import {
  ROOM_BOOKING_CHALLENGE_LABEL,
  ROOM_BOOKING_CODE_LABEL,
  ROOM_BOOKING_HASH_PREFIX,
  ROOM_BOOKING_OTP_DIGITS,
} from './bookings.online.constants.ts';

const HEX_DIGEST_PATTERN = /^[a-f0-9]{64}$/;

/**
 * The room-scoped HMAC key. Room booking challenges deliberately do not share the event booking
 * key: a key that leaks for one public flow must not sign codes for the other.
 */
export function roomBookingSecret(): string {
  const secret = readEnvironment().ROOM_BOOKING_SECRET;
  if (!secret) throw new ApiError(503, 'ROOM_BOOKING_VERIFICATION_UNAVAILABLE');
  return secret;
}

function sign(secret: string, ...data: string[]): string {
  return createHmac('sha256', secret).update(JSON.stringify(data)).digest('hex');
}

function matchesDigest(actual: string, expected: string): boolean {
  return (
    HEX_DIGEST_PATTERN.test(actual) &&
    timingSafeEqual(Buffer.from(actual), Buffer.from(expected))
  );
}

/** A six-digit code with leading zeros preserved. */
export function generateRoomBookingCode(): string {
  return String(randomInt(10 ** ROOM_BOOKING_OTP_DIGITS)).padStart(
    ROOM_BOOKING_OTP_DIGITS,
    '0',
  );
}

/** Unsigned HMAC digest of one code for one normalised recipient. */
function roomBookingCodeDigest(secret: string, email: string, code: string): string {
  return sign(secret, ROOM_BOOKING_CODE_LABEL, normalizeEmail(email) ?? '', code);
}

/**
 * Stored `verification_codes.code_hash` value: the room domain tag plus the digest. The tag keeps
 * the value outside the event flow's 64-hex shape, so neither flow can accept the other's row.
 */
export function storedRoomBookingCodeHash(
  secret: string,
  email: string,
  code: string,
): string {
  return ROOM_BOOKING_HASH_PREFIX + roomBookingCodeDigest(secret, email, code);
}

export function roomBookingCodeMatches(
  storedHash: string,
  secret: string,
  email: string,
  code: string,
): boolean {
  if (!storedHash.startsWith(ROOM_BOOKING_HASH_PREFIX)) return false;
  return matchesDigest(
    storedHash.slice(ROOM_BOOKING_HASH_PREFIX.length),
    roomBookingCodeDigest(secret, email, code),
  );
}

/** Opaque challenge reference: the row ID plus its signature, so a client cannot address a row. */
export function roomBookingChallengeReference(secret: string, id: number): string {
  return `${id}.${sign(secret, ROOM_BOOKING_CHALLENGE_LABEL, String(id))}`;
}

/** Resolves the challenge row ID, or `null` when the reference is malformed or not ours. */
export function roomBookingChallengeId(
  secret: string,
  reference: string,
): number | null {
  const [idPart = '', signature = ''] = reference.split('.');
  const id = resourceIdValue.safeParse(Number(idPart));
  if (!id.success || !/^[1-9]\d*$/.test(idPart)) return null;
  const expected = sign(secret, ROOM_BOOKING_CHALLENGE_LABEL, idPart);
  return matchesDigest(signature, expected) ? id.data : null;
}
