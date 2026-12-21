export const PAYMENT_TRANSACTION_ENTITY_TYPE = "PaymentTransaction" as const;

/** Viewing payable sources and collecting money require the sales till permission. */
export const PAYMENTS_MANAGE_PERMISSION = "sales.manage" as const;
