import { z } from "zod";
import { MAX_SIGNED_INT, MAX_UNSIGNED_SMALLINT } from "../../common/constants/database-limits.constants.ts";
import { paginationParameters, validPageOffset } from "../../common/pagination.ts";
import { resourceIdValue } from "../../common/schemas/resource-id.schema.ts";
import { BOOKING_CODE_MIN_DIGITS, BOOKING_CODE_PREFIX, DELIVERY_STATES, OTP_DIGITS } from "./constants/event-reservations.constants.ts";
import { bookingCode, bookingId, normalizePhone } from "./utils/booking-identity.ts";

const maxBookingIdDigits = String(MAX_SIGNED_INT).length;
const bookingCodePattern = new RegExp(`^${BOOKING_CODE_PREFIX}\\d{${BOOKING_CODE_MIN_DIGITS},${maxBookingIdDigits}}$`);
const otpPattern = new RegExp(`^\\d{${OTP_DIGITS}}$`);

export const bookingCodeInput = z.string().regex(bookingCodePattern).refine((code) => {
  const id = bookingId(code);
  return resourceIdValue.safeParse(id).success && bookingCode(id) === code;
}, "Use the booking reference shown on the receipt.");

export const bookingEmail = z.string().trim().toLowerCase().pipe(z.email().max(100));
export const confirmationAttemptStatus = z.enum(DELIVERY_STATES).exclude(["NO_EMAIL"]);
export type ConfirmationAttemptStatus = z.output<typeof confirmationAttemptStatus>;
const phone = z.string().trim().min(7).max(32).refine((value) => normalizePhone(value) !== null, "Use a valid phone number.");
const bookingIntent = z.strictObject({
  contactName: z.string().trim().min(1).max(100),
  phone,
  guestCount: z.int().min(1).max(MAX_UNSIGNED_SMALLINT),
  notes: z.string().trim().max(255).optional(),
  termsToken: z.string().regex(/^[a-f0-9]{64}$/),
});

export const onlineBookingIntent = bookingIntent.extend({ email: bookingEmail });
export const verificationRequest = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("CREATE"), programId: resourceIdValue, booking: onlineBookingIntent }),
  z.strictObject({ action: z.literal("MANAGE"), email: bookingEmail }),
]);

const challengeFields = {
  challenge: z.string().regex(/^[1-9]\d{0,9}\.[a-f0-9]{64}$/),
  code: z.string().regex(otpPattern),
};
export const managementConfirmation = z.strictObject({ email: bookingEmail, ...challengeFields });
export const onlineCreation = onlineBookingIntent.extend(challengeFields);
export const staffCreation = bookingIntent.extend({
  email: bookingEmail.optional(),
  guestConfirmed: z.literal(true),
});
export const bookingReference = z.strictObject({ bookingCode: bookingCodeInput });
export const staffCancellation = bookingReference.extend({ reason: z.string().trim().min(1).max(255) });
export const guestLookup = z.strictObject(paginationParameters).refine(validPageOffset, { path: ["page"] });
export const staffLookup = z.strictObject({
  search: z.discriminatedUnion("by", [
    z.strictObject({ by: z.literal("CODE"), value: bookingCodeInput }),
    z.strictObject({ by: z.literal("EMAIL"), value: bookingEmail }),
    z.strictObject({ by: z.literal("PHONE"), value: phone }),
  ]),
  ...paginationParameters,
}).refine(validPageOffset, { path: ["page"] });

export type OnlineBookingIntent = z.output<typeof onlineBookingIntent>;
export type OnlineCreation = z.output<typeof onlineCreation>;
export type StaffCreation = z.output<typeof staffCreation>;
export type StaffLookup = z.output<typeof staffLookup>;
export type VerificationRequest = z.output<typeof verificationRequest>;
export type ManagementConfirmation = z.output<typeof managementConfirmation>;
