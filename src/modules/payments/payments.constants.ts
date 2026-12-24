import { REPORTS_READ_PERMISSION } from "../../common/constants/permissions.constants.ts";

export const PAYMENT_TRANSACTION_ENTITY_TYPE = "PaymentTransaction" as const;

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
