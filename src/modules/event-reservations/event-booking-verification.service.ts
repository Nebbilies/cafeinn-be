import { createHmac, randomInt, timingSafeEqual } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import { createLogger } from "../../common/logger.ts";
import { resourceIdValue } from "../../common/schemas/resource-id.schema.ts";
import { readEnvironment } from "../../config/env.ts";
import type { Transaction } from "../../database/transaction.ts";
import {
  MANAGEMENT_DURATION_MS, OTP_ATTEMPTS, OTP_COOLDOWN_MS, OTP_DIGITS, OTP_DURATION_MINUTES, OTP_DURATION_MS,
} from "./constants/event-reservations.constants.ts";
import { normalizePhone } from "./utils/booking-identity.ts";
import type { ManagementConfirmation, OnlineBookingIntent, VerificationRequest } from "./event-reservations.schema.ts";
import { bookingEmail } from "./event-reservations.schema.ts";
import { bookingTransaction } from "./event-reservations.transaction.ts";
import { createChallenge, expireChallenge, failChallenge, lockChallenge, lockLatestChallenge } from "./event-booking-verification.repository.ts";
import { sendMail } from "../notifications/mail.service.ts";
import { safeMailError } from "../notifications/utils/mail-outcome.ts";
import { z } from "zod";

export type BookingMailer = typeof sendMail;
type VerificationLogger = Pick<ReturnType<typeof createLogger>, "warn">;
let verificationLogger: VerificationLogger | undefined;

type BookingProof = {
  email: string;
  scope: string[];
};

function key() {
  const secret = readEnvironment().EVENT_BOOKING_SECRET;
  if (!secret) throw new ApiError(503, "EVENT_BOOKING_VERIFICATION_UNAVAILABLE");
  return secret;
}

function signed(secret: string, ...data: string[]) {
  return createHmac("sha256", secret).update(JSON.stringify(data)).digest("hex");
}

function equalsDigest(actual: string, expected: string) {
  return /^[a-f0-9]{64}$/.test(actual) && timingSafeEqual(Buffer.from(actual), Buffer.from(expected));
}

export function creationProof(programId: number, booking: OnlineBookingIntent): BookingProof {
  return {
    email: booking.email,
    scope: ["create", String(programId), booking.contactName, normalizePhone(booking.phone) ?? "",
      String(booking.guestCount), booking.notes || "", booking.termsToken],
  };
}

function managementProof(email: string): BookingProof {
  return { email, scope: ["manage"] };
}

function codeHash(secret: string, { email, scope }: BookingProof, code: string) {
  return signed(secret, "event-booking-otp", email, ...scope, code);
}

function challengeReference(secret: string, id: number) {
  return `${id}.${signed(secret, "event-booking-challenge", String(id))}`;
}

export function invalidBookingCode() {
  return new ApiError(400, "INVALID_BOOKING_CODE");
}

export async function requestBookingCode(
  input: VerificationRequest,
  mailer: BookingMailer = sendMail,
  logger?: VerificationLogger,
) {
  const secret = key();
  const proof = input.action === "CREATE" ? creationProof(input.programId, input.booking) : managementProof(input.email);
  const code = String(randomInt(10 ** OTP_DIGITS)).padStart(OTP_DIGITS, "0");
  const issued = await bookingTransaction(async (tx) => {
    const previous = await lockLatestChallenge(tx, proof.email);
    const now = new Date();
    if (previous && now.getTime() - previous.createdAt.getTime() < OTP_COOLDOWN_MS)
      throw new ApiError(429, "RATE_LIMITED");
    const expiresAt = new Date(now.getTime() + OTP_DURATION_MS);
    const { id } = await createChallenge(tx, proof.email, codeHash(secret, proof, code), now, expiresAt);
    return { id, expiresAt };
  }, "RepeatableRead");
  try {
    await mailer({
      to: proof.email,
      subject: "CafeInn · Mã xác thực đặt chỗ sự kiện",
      text: `Mã xác thực CafeInn: ${code}. Mã có hiệu lực trong ${OTP_DURATION_MINUTES} phút.`,
    });
  } catch (error) {
    const log = logger ?? (verificationLogger ??= createLogger(readEnvironment().LOG_LEVEL));
    log.warn(
      { challengeId: issued.id, error: safeMailError(error) },
      "Unable to send event booking verification email.",
    );
  }
  return { challenge: challengeReference(secret, issued.id), expiresAt: issued.expiresAt.toISOString() };
}

export async function consumeBookingCode(
  tx: Transaction,
  proof: BookingProof,
  input: { challenge: string; code: string },
) {
  const secret = key();
  const [reference = "", signature = ""] = input.challenge.split(".");
  const id = resourceIdValue.safeParse(Number(reference));
  if (!id.success || !equalsDigest(signature, signed(secret, "event-booking-challenge", reference))) return null;
  const row = await lockChallenge(tx, id.data);
  const now = new Date();
  if (row?.recipientEmail !== proof.email || row.failedAttempts >= OTP_ATTEMPTS || row.expiresAt <= now) return null;
  if (!equalsDigest(row.codeHash, codeHash(secret, proof, input.code))) {
    await failChallenge(tx, row.id);
    return null;
  }
  await expireChallenge(tx, row.id, now);
  return now;
}

const accessClaims = z.strictObject({ email: bookingEmail, expiresAt: z.int().positive() });

export function issueBookingAccess(email: string) {
  const expiresAt = Date.now() + MANAGEMENT_DURATION_MS;
  const payload = Buffer.from(JSON.stringify({ email, expiresAt }), "utf8").toString("base64url");
  const signature = signed(key(), "event-booking-management", payload);
  return { accessToken: `${payload}.${signature}`, expiresAt: new Date(expiresAt).toISOString() };
}

export async function verifyManagementCode(input: ManagementConfirmation) {
  const verifiedAt = await bookingTransaction((tx) => consumeBookingCode(tx, managementProof(input.email), input));
  if (!verifiedAt) throw invalidBookingCode();
  return issueBookingAccess(input.email);
}

export function verifiedBookingEmail(header: string | undefined) {
  const invalid = () => new ApiError(401, "BOOKING_ACCESS_REQUIRED");
  const match = /^Bearer ([A-Za-z0-9_-]{1,400})\.([a-f0-9]{64})$/i.exec(header ?? "");
  if (!match) throw invalid();
  const [, payload, signature] = match;
  if (!equalsDigest(signature, signed(key(), "event-booking-management", payload))) throw invalid();
  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    throw invalid();
  }
  const claims = accessClaims.safeParse(decoded);
  if (!claims.success || claims.data.expiresAt <= Date.now()) throw invalid();
  return claims.data.email;
}
