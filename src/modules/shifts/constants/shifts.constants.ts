/** Cash-drawer custody actions require the sales-staff till permission. */
export const SHIFTS_MANAGE_PERMISSION = "sales.manage" as const;

export const CASHIER_SHIFT_ENTITY_TYPE = "CashierShift" as const;

/** Shift history is readable without till control, so it needs its own grant. */
export { REPORTS_READ_PERMISSION as SHIFTS_REPORT_PERMISSION } from "../../../common/constants/permissions.constants.ts";

export const SHIFT_CASH_MOVEMENT_KINDS = ["CASH_IN", "CASH_OUT"] as const;

/** Derived custody state: an open shift has no close instant. */
export const SHIFT_HISTORY_STATUSES = ["OPEN", "CLOSED"] as const;

export const SHIFT_HISTORY_SORT_FIELDS = ["openedAt", "closedAt", "id"] as const;

export const SHIFT_HISTORY_SORT_ORDERS = ["asc", "desc"] as const;

export const DEFAULT_SHIFT_HISTORY_SORT = "openedAt" as const;

export const DEFAULT_SHIFT_HISTORY_SORT_ORDER = "desc" as const;

export const MAX_SHIFT_REASON_LENGTH = 255;

/** `cashier_shifts.explanation` is VARCHAR(255); non-zero differences must fill it. */
export const MAX_SHIFT_EXPLANATION_LENGTH = 255;

/** Refund requests that still represent unresolved handover work. */
export const PENDING_HANDOVER_REFUND_STATUSES = [
  "PENDING_APPROVAL",
  "APPROVED",
  "FAILED",
] as const;

/**
 * One immediate `FOR UPDATE NOWAIT` attempt plus a final blocking `FOR UPDATE`
 * attempt. The immediate attempts fail fast so concurrent opens can be observed
 * without sleeps; the blocking attempt converts a real race into the ordinary
 * `SHIFT_ALREADY_OPEN` state check after the winner commits.
 */
export const SHIFT_LOCK_ATTEMPTS = 2;

export const SHIFT_WRITE_LOCK_ID = 1;
