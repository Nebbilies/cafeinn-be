import { MAX_UNSIGNED_INT } from "../../common/constants/database-limits.constants.ts";

const CRC_POLYNOMIAL = 0x1021;
const CRC_INITIAL = 0xffff;
const NAPAS_GUID = "A000000727";
const NAPAS_ACCOUNT_TRANSFER_SERVICE = "QRIBFTTA";
const CURRENCY_VND = "704";
const COUNTRY_VN = "VN";
const MAX_TLV_VALUE_BYTES = 99;
const BANK_BIN_PATTERN = /^\d{6}$/;
const ACCOUNT_NUMBER_PATTERN = /^[A-Za-z0-9]{1,55}$/;
const ASCII_PRINTABLE_PATTERN = /^[\x20-\x7e]+$/;

export type VietQrPayloadInput = {
  bankBin: string;
  accountNumber: string;
  amount: number;
  transferContent: string;
};

/**
 * CRC-16/CCITT-FALSE (poly 0x1021, init 0xFFFF, no reflection, xorout 0x0000)
 * rendered as four uppercase hexadecimal characters.
 */
export function crc16CcittFalse(value: string): string {
  let crc = CRC_INITIAL;
  for (const byte of Buffer.from(value, "ascii")) {
    crc ^= byte << 8;
    for (let bit = 0; bit < 8; bit += 1) {
      if ((crc & 0x8000) !== 0) {
        crc = ((crc << 1) ^ CRC_POLYNOMIAL) & 0xffff;
      } else {
        crc = (crc << 1) & 0xffff;
      }
    }
  }
  return crc.toString(16).toUpperCase().padStart(4, "0");
}

function encodeTlv(tag: string, value: string): string {
  const length = Buffer.byteLength(value, "ascii");
  if (length > MAX_TLV_VALUE_BYTES) {
    throw new Error(`VietQR TLV ${tag} value exceeds ${MAX_TLV_VALUE_BYTES} bytes.`);
  }
  return tag + String(length).padStart(2, "0") + value;
}

/**
 * Build a dynamic EMVCo NAPAS 247 VietQR payload with the exact integer VND
 * amount and a trailing CRC-16/CCITT-FALSE checksum.
 */
export function buildVietQrPayload(input: VietQrPayloadInput): string {
  if (!BANK_BIN_PATTERN.test(input.bankBin)) {
    throw new Error("VietQR bank BIN must be a 6-digit numeric string.");
  }
  if (!ACCOUNT_NUMBER_PATTERN.test(input.accountNumber)) {
    throw new Error("VietQR account number must be ASCII alphanumeric.");
  }
  if (
    !Number.isInteger(input.amount) ||
    input.amount <= 0 ||
    input.amount > MAX_UNSIGNED_INT
  ) {
    throw new Error("VietQR amount must be a positive integer VND value.");
  }
  if (!ASCII_PRINTABLE_PATTERN.test(input.transferContent)) {
    throw new Error("VietQR transfer content must be printable ASCII.");
  }

  const beneficiary =
    encodeTlv("00", input.bankBin) + encodeTlv("01", input.accountNumber);
  const merchantAccountInfo =
    encodeTlv("00", NAPAS_GUID) +
    encodeTlv("01", beneficiary) +
    encodeTlv("02", NAPAS_ACCOUNT_TRANSFER_SERVICE);
  const additionalData = encodeTlv("08", input.transferContent);
  const payload =
    encodeTlv("00", "01") +
    encodeTlv("01", "12") +
    encodeTlv("38", merchantAccountInfo) +
    encodeTlv("53", CURRENCY_VND) +
    encodeTlv("54", String(input.amount)) +
    encodeTlv("58", COUNTRY_VN) +
    encodeTlv("62", additionalData);
  const withCrcTag = payload + "6304";
  return withCrcTag + crc16CcittFalse(withCrcTag);
}
