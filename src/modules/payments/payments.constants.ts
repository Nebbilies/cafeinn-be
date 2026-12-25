import { REPORTS_READ_PERMISSION } from "../../common/constants/permissions.constants.ts";

export const PAYMENT_TRANSACTION_ENTITY_TYPE = "PaymentTransaction" as const;
export const RECEIPT_ENTITY_TYPE = "Receipt" as const;
export const DISPLAY_SESSION_ENTITY_TYPE = "DisplaySession" as const;

/** Refund request statuses that hold part of an allocation's refundable balance. */
export const REFUND_RESERVING_STATUSES = [
  "PENDING_APPROVAL",
  "APPROVED",
  "FAILED",
] as const;

/** Viewing payable sources and collecting money require the sales till permission. */
export const PAYMENTS_MANAGE_PERMISSION = "sales.manage" as const;

/** Manual reconciliation resolves unresolved payment cases. */
export const PAYMENTS_RECONCILE_PERMISSION = "refunds.approve" as const;

/** Reading the reconciliation queue accepts either approval or reporting access. */
export const PAYMENTS_RECONCILIATION_READ_PERMISSIONS = [
  PAYMENTS_RECONCILE_PERMISSION,
  REPORTS_READ_PERMISSION,
] as const;

export const PAYMENT_WEBHOOK_BODY_LIMIT = "64kb" as const;
export const PAYMENT_WEBHOOK_SIGNATURE_HEADER = "x-sepay-signature" as const;
export const PAYMENT_WEBHOOK_TIMESTAMP_HEADER = "x-sepay-timestamp" as const;
export const MAX_BANK_REFERENCE_LENGTH = 50;
export const MAX_TRANSFER_CONTENT_LENGTH = 255;
export const MAX_RECONCILIATION_NOTE_LENGTH = 255;

/** Customer display session token entropy and lifecycle limits. */
export const DISPLAY_SESSION_TOKEN_BYTES = 32;
export const DISPLAY_SESSION_TOKEN_HEX_LENGTH = DISPLAY_SESSION_TOKEN_BYTES * 2;
export const DEFAULT_DISPLAY_SESSION_TTL_SECONDS = 900;
export const DISPLAY_GUEST_RATE_LIMIT_PER_MINUTE = 120;
export const DISPLAY_CACHE_CONTROL_HEADER = "private, no-store" as const;

export const DISPLAY_SESSION_STATUSES = ["ACTIVE", "CLOSED", "EXPIRED"] as const;
export const DISPLAY_PAYMENT_STATUSES = [
  "WAITING_PAYMENT",
  "AWAITING_TRANSFER",
  "PARTIALLY_PAID",
  "RECONCILIATION_REQUIRED",
  "PAID",
  "CANCELLED",
] as const;

/** Internal receipt labeling, formatting, and delivery bounds. */
export const INTERNAL_RECEIPT_LABEL = "Internal Receipt" as const;
export const INTERNAL_RECEIPT_DISCLAIMER =
  "Internal payment receipt only. This document is not a legal electronic invoice (VAT invoice)." as const;
export const MAX_RECEIPT_EMAIL_LENGTH = 100;
export const RECEIPT_DELIVERY_CHANNELS = ["PRINT", "EMAIL"] as const;
export const RECEIPT_COPY_KINDS = ["ORIGINAL", "COPY"] as const;
export const RECEIPT_TRANSACTION_CODE_PREFIX = "TX" as const;
export const RECEIPT_TRANSACTION_CODE_MIN_DIGITS = 6;
export const RECEIPT_CLAIM_RELEASE_DELAYS_MS = [0, 100, 250] as const;

/** Stable error codes for customer display sessions and receipt issuance. */
export const PAYMENT_ERROR_CODES = {
  DISPLAY_SESSION_NOT_FOUND: "DISPLAY_SESSION_NOT_FOUND",
  DISPLAY_SESSION_EXPIRED: "DISPLAY_SESSION_EXPIRED",
  DISPLAY_SESSION_CLOSED: "DISPLAY_SESSION_CLOSED",
  PAYMENT_TRANSACTION_NOT_FOUND: "PAYMENT_TRANSACTION_NOT_FOUND",
  TRANSACTION_NOT_CONFIRMED: "TRANSACTION_NOT_CONFIRMED",
  RECEIPT_EXISTS: "RECEIPT_EXISTS",
  RECEIPT_NOT_FOUND: "RECEIPT_NOT_FOUND",
  RECEIPT_DELIVERY_PENDING: "RECEIPT_DELIVERY_PENDING",
  RECEIPT_DELIVERY_FAILED: "RECEIPT_DELIVERY_FAILED",
} as const;
