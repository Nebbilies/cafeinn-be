const PHONE_IDENTITY_PREFIX = "phone:";
const EMAIL_IDENTITY_PREFIX = "email:";

// Normalised phone numbers keep 10 to 15 digits so they fit the VARCHAR(15)
// phone columns; the first digit is never a trunk zero because it carries the
// country code.
const PHONE_DIGITS = /^[1-9]\d{9,14}$/;

export type BookingIdentityInput = {
  phone?: string | null;
  email?: string | null;
};

export function normalizeEmail(value: string | null | undefined) {
  return value?.trim().toLowerCase() || null;
}

export function normalizePhone(value: string | null | undefined) {
  const withVietnameseTrunkRemoved = value?.replace(/^(\s*(?:\+|00)\s*84)[\s.-]*\(0\)/, "$1");
  if (/^\s*(?:\+|00).*\(0\)/.test(withVietnameseTrunkRemoved ?? "")) return null;
  const compact = withVietnameseTrunkRemoved?.replace(/[\s().-]/g, "");
  if (!compact) return null;
  let digits = compact;
  if (compact.startsWith("+")) digits = compact.slice(1);
  else if (compact.startsWith("00")) digits = compact.slice(2);
  else if (compact.startsWith("0")) digits = `84${compact.slice(1)}`;
  digits = digits.replace(/^840+/, "84");
  return PHONE_DIGITS.test(digits) ? digits : null;
}

export function storedPhoneFormats(phone: string) {
  const formats = [phone, `+${phone}`, `00${phone}`];
  if (phone.startsWith("84")) formats.push(`0${phone.slice(2)}`);
  return formats;
}

/**
 * Returns the deterministic identity keys for a booking representative, sorted
 * ascending so callers acquire per-identity locks in one stable order. A
 * customer is the same customer when any key matches: normalised phone OR
 * normalised email. Invalid or missing contacts contribute no key.
 */
export function bookingIdentityKeys({ phone, email }: BookingIdentityInput) {
  const keys: string[] = [];
  const normalizedPhone = normalizePhone(phone);
  if (normalizedPhone) keys.push(PHONE_IDENTITY_PREFIX + normalizedPhone);
  const normalizedEmail = normalizeEmail(email);
  if (normalizedEmail) keys.push(EMAIL_IDENTITY_PREFIX + normalizedEmail);
  return keys.sort((left, right) => left.localeCompare(right));
}
