const PHONE_DIGITS = /^[1-9]\d{0,14}$/;

/** Normalizes a phone to country-code digits, subject to the caller's minimum length. */
export function normalizePhone(value: string | null | undefined, minDigits = 7) {
  const withVietnameseTrunkRemoved = value?.replace(/^(\s*(?:\+|00)\s*84)[\s.-]*\(0\)/, "$1");
  if (/^\s*(?:\+|00).*\(0\)/.test(withVietnameseTrunkRemoved ?? "")) return null;
  const compact = withVietnameseTrunkRemoved?.replace(/[\s().-]/g, "");
  if (!compact) return null;
  let digits = compact;
  if (compact.startsWith("+")) digits = compact.slice(1);
  else if (compact.startsWith("00")) digits = compact.slice(2);
  else if (compact.startsWith("0")) digits = `84${compact.slice(1)}`;
  digits = digits.replace(/^840+/, "84");
  return digits.length >= minDigits && PHONE_DIGITS.test(digits) ? digits : null;
}

export function storedPhoneFormats(phone: string) {
  const formats = [phone, `+${phone}`, `00${phone}`];
  if (phone.startsWith("84")) formats.push(`0${phone.slice(2)}`);
  return formats;
}
