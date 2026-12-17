import { normalizePhone as normalizeSharedPhone } from "./utils/phone.ts";

export { storedPhoneFormats } from "./utils/phone.ts";

const PHONE_IDENTITY_PREFIX = "phone:";
const EMAIL_IDENTITY_PREFIX = "email:";

const MIN_ROOM_BOOKING_PHONE_DIGITS = 10;

export type BookingIdentityInput = {
  phone?: string | null;
  email?: string | null;
};

export function normalizeEmail(value: string | null | undefined) {
  return value?.trim().toLowerCase() || null;
}

/** Room booking applies the 10-digit minimum to the shared canonical form. */
export function normalizePhone(
  value: string | null | undefined,
  minDigits = MIN_ROOM_BOOKING_PHONE_DIGITS,
) {
  return normalizeSharedPhone(value, minDigits);
}

/**
 * Returns the sorted identity keys for a booking representative. A customer is
 * the same customer when any key matches: normalised phone OR normalised email.
 * Invalid or missing contacts contribute no key.
 */
export function bookingIdentityKeys({ phone, email }: BookingIdentityInput) {
  const keys: string[] = [];
  const normalizedPhone = normalizePhone(phone);
  if (normalizedPhone) keys.push(PHONE_IDENTITY_PREFIX + normalizedPhone);
  const normalizedEmail = normalizeEmail(email);
  if (normalizedEmail) keys.push(EMAIL_IDENTITY_PREFIX + normalizedEmail);
  return keys.sort((left, right) => left.localeCompare(right));
}
