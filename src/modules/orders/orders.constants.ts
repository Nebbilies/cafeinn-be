export const ORDER_CODE_PREFIX = "DH";
export const ORDER_CODE_MIN_DIGITS = 3;
export const ORDER_ENTITY_TYPE = "Order";

/** Counter order entry and reads require the sales-staff till permission. */
export const ORDERS_MANAGE_PERMISSION = "sales.manage" as const;

/** One idempotency namespace for every counter order entry, whatever its service context. */
export const ORDER_ENTRY_SCOPE = "ORDER_ENTRY" as const;

/**
 * One add-on namespace per order, appended as `<scope>:<orderId>`, so the same
 * request key on another order or on order entry stays independent.
 */
export const ORDER_ITEM_ADD_SCOPE = "ORDER_ITEM_ADD" as const;

/**
 * One edit namespace per order line, appended as `<scope>:<orderId>:<orderItemId>`,
 * so the same request key on another line or order stays independent.
 */
export const ORDER_ITEM_EDIT_SCOPE = "ORDER_ITEM_EDIT" as const;

/** `order_items.notes` and the client request key column are both VARCHAR(255)/VARCHAR(128). */
export const MAX_ORDER_NOTE_LENGTH = 255;
export const MAX_ORDER_REQUEST_KEY_LENGTH = 128;

/** Cap lines per order write request, matching `MAX_PREPARATION_LINES_PER_REQUEST`. */
export const MAX_ORDER_LINES_PER_REQUEST = 100;
