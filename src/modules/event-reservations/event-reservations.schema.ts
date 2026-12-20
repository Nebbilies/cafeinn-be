import { z } from "zod";
import { MAX_UNSIGNED_SMALLINT } from "../../common/constants/database-limits.constants.ts";
import { paginationParameters, validPageOffset } from "../../common/pagination.ts";
import { resourceIdValue } from "../../common/schemas/resource-id.schema.ts";
import { DELIVERY_STATES, OTP_DIGITS } from "./constants/event-reservations.constants.ts";
import { bookingCodeInput, bookingPhone } from "./utils/booking-validation.ts";

const otpPattern = new RegExp(`^\\d{${OTP_DIGITS}}$`);

export const bookingEmail = z.string().trim().toLowerCase().pipe(z.email().max(100));
export const confirmationAttemptStatus = z.enum(DELIVERY_STATES).exclude(["NO_EMAIL"]);
export type ConfirmationAttemptStatus = z.output<typeof confirmationAttemptStatus>;
const bookingIntent = z.strictObject({
  contactName: z.string().trim().min(1).max(100),
  phone: bookingPhone,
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
const staffSession = { expectedSessionId: z.uuid() };
export const staffCreation = bookingIntent.extend({
  email: bookingEmail.optional(),
  guestConfirmed: z.literal(true),
  ...staffSession,
});
export const bookingReference = z.strictObject({ bookingCode: bookingCodeInput });
export const staffBookingReference = bookingReference.extend(staffSession);
export const staffCancellation = staffBookingReference.extend({ reason: z.string().trim().min(1).max(255) });
export const guestLookup = z.strictObject(paginationParameters).refine(validPageOffset, { path: ["page"] });
export const staffLookup = z.strictObject({
  ...staffSession,
  search: z.discriminatedUnion("by", [
    z.strictObject({ by: z.literal("CODE"), value: bookingCodeInput }),
    z.strictObject({ by: z.literal("EMAIL"), value: bookingEmail }),
    z.strictObject({ by: z.literal("PHONE"), value: bookingPhone }),
  ]),
  ...paginationParameters,
}).refine(validPageOffset, { path: ["page"] });

export type OnlineBookingIntent = z.output<typeof onlineBookingIntent>;
export type OnlineCreation = z.output<typeof onlineCreation>;
export type StaffCreation = z.output<typeof staffCreation>;
export type StaffLookup = z.output<typeof staffLookup>;
export type VerificationRequest = z.output<typeof verificationRequest>;
export type ManagementConfirmation = z.output<typeof managementConfirmation>;
