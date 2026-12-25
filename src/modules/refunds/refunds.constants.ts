export const CANCELLATIONS_MANAGE_PERMISSION = "sales.manage" as const;
export const REFUNDS_REQUEST_PERMISSION = "refunds.request" as const;
export const REFUNDS_APPROVE_PERMISSION = "refunds.approve" as const;
export const REFUNDS_EXECUTE_PERMISSIONS = [
  CANCELLATIONS_MANAGE_PERMISSION,
  REFUNDS_REQUEST_PERMISSION,
] as const;
export const REFUNDS_READ_PERMISSIONS = [
  REFUNDS_REQUEST_PERMISSION,
  REFUNDS_APPROVE_PERMISSION,
] as const;

export {
  MAX_BANK_REFERENCE_LENGTH,
  MAX_RECONCILIATION_NOTE_LENGTH,
  MAX_TRANSFER_CONTENT_LENGTH,
} from "../payments/payments.constants.ts";

export const ORDER_ENTITY_TYPE = "Order" as const;
export const ITEM_CANCELLATION_ENTITY_TYPE = "ItemCancellationRequest" as const;
export const REFUND_REQUEST_ENTITY_TYPE = "RefundRequest" as const;

export const MAX_CANCELLATION_REASON_LENGTH = 255;
export const MAX_CANCELLATION_REQUEST_KEY_LENGTH = 128;
export const MAX_APPROVAL_BASIS_LENGTH = 255;
export const MAX_RETURNED_ITEMS = 100;
export const MAX_CANCEL_LOCK_ATTEMPTS = 5;
export const AUTO_REFUND_KEY_PREFIX = "item-cancel:" as const;

export const REFUND_STATUSES = [
  "PENDING_APPROVAL",
  "APPROVED",
  "REJECTED",
  "COMPLETED",
  "FAILED",
] as const;

export const REFUND_SOURCE_KINDS = [
  "ORDER_ITEMS",
  "EVENT_SURCHARGE",
  "ROOM_RENTAL",
] as const;
