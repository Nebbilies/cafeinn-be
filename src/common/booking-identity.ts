const PHONE_IDENTITY_PREFIX = "phone:";
const EMAIL_IDENTITY_PREFIX = "email:";

// Normalised phone numbers keep 10 to 15 digits so they fit the VARCHAR(15)
// phone columns; the first digit is never a trunk zero because it carries the
// country code. A caller may ask for a shorter legacy floor instead.
const MAX_PHONE_DIGITS = 15;
const MIN_ROOM_BOOKING_PHONE_DIGITS = 10;

function phoneDigitsPattern(minDigits: number): RegExp {
  return new RegExp(String.raw`^[1-9]\d{${minDigits - 1},${MAX_PHONE_DIGITS - 1}}$`);
}

export type BookingIdentityInput = {
  phone?: string | null;
  email?: string | null;
};

export function normalizeEmail(value: string | null | undefined) {
  return value?.trim().toLowerCase() || null;
}

/**
 * Normalises one phone number to its country-code form. `minDigits` keeps a legacy caller's
 * shorter range: event booking still accepts 7 digits, room booking requires 10.
 */
export function normalizePhone(
  value: string | null | undefined,
  minDigits = MIN_ROOM_BOOKING_PHONE_DIGITS,
) {
  const withVietnameseTrunkRemoved = value?.replace(/^(\s*(?:\+|00)\s*84)[\s.-]*\(0\)/, "$1");
  if (/^\s*(?:\+|00).*\(0\)/.test(withVietnameseTrunkRemoved ?? "")) return null;
  const compact = withVietnameseTrunkRemoved?.replace(/[\s().-]/g, "");
  if (!compact) return null;
  let digits = compact;
  if (compact.startsWith("+")) digits = compact.slice(1);
  else if (compact.startsWith("00")) digits = compact.slice(2);
  else if (compact.startsWith("0")) digits = `84${compact.slice(1)}`;
  digits = digits.replace(/^840+/, "84");
  return phoneDigitsPattern(minDigits).test(digits) ? digits : null;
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
