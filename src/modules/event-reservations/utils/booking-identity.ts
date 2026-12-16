import { BOOKING_CODE_MIN_DIGITS, BOOKING_CODE_PREFIX } from "../constants/event-reservations.constants.ts";

export function bookingCode(id: number) {
  return BOOKING_CODE_PREFIX + String(id).padStart(BOOKING_CODE_MIN_DIGITS, "0");
}

export function bookingId(code: string) {
  return Number(code.slice(BOOKING_CODE_PREFIX.length));
}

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
  return /^[1-9]\d{6,14}$/.test(digits) ? digits : null;
}

export function storedPhoneFormats(phone: string) {
  const formats = [phone, `+${phone}`, `00${phone}`];
  if (phone.startsWith("84")) formats.push(`0${phone.slice(2)}`);
  return formats;
}
