export const ORDER_CODE_PREFIX = "DH";
export const ORDER_CODE_MIN_DIGITS = 3;
export const ORDER_ENTITY_TYPE = "Order";

/** Counter order entry and reads require the sales-staff till permission. */
export const ORDERS_MANAGE_PERMISSION = "sales.manage" as const;
