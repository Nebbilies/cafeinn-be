export const PAYMENT_TRANSACTION_ENTITY_TYPE = "PaymentTransaction" as const;

/** Viewing payable sources and collecting money require the sales till permission. */
export const PAYMENTS_MANAGE_PERMISSION = "sales.manage" as const;

export const PAYMENT_WEBHOOK_BODY_LIMIT = "64kb" as const;
export const PAYMENT_WEBHOOK_SIGNATURE_HEADER = "x-sepay-signature" as const;
export const PAYMENT_WEBHOOK_TIMESTAMP_HEADER = "x-sepay-timestamp" as const;
export const MAX_BANK_REFERENCE_LENGTH = 50;
export const MAX_TRANSFER_CONTENT_LENGTH = 255;
export const MAX_RECONCILIATION_NOTE_LENGTH = 255;
