/** Entity type recorded on every charge-adjustment audit entry. */
export const CHARGE_ADJUSTMENT_ENTITY_TYPE = "ChargeAdjustmentRequest" as const;

/** Requesting a waiver or reduction is a sales duty. */
export const CHARGE_ADJUSTMENTS_REQUEST_PERMISSION = "refunds.request" as const;

/** Approving or rejecting a waiver or reduction is an approval duty. */
export const CHARGE_ADJUSTMENTS_DECIDE_PERMISSION = "refunds.approve" as const;

/** Reading adjustment requests accepts either refund duty. */
export const CHARGE_ADJUSTMENTS_READ_PERMISSIONS = [
  CHARGE_ADJUSTMENTS_REQUEST_PERMISSION,
  CHARGE_ADJUSTMENTS_DECIDE_PERMISSION,
] as const;

/** Adjustment statuses that still hold part of a source's remaining due. */
export const CHARGE_ADJUSTMENT_RESERVING_STATUSES = ["PENDING_APPROVAL"] as const;

/** Column limits of `charge_adjustment_requests`. */
export const MAX_CHARGE_ADJUSTMENT_REASON_LENGTH = 255;
export const MAX_CHARGE_ADJUSTMENT_APPROVAL_BASIS_LENGTH = 255;
export const MAX_CHARGE_ADJUSTMENT_REQUEST_KEY_LENGTH = 128;

/** Operation scope hashed into a request fingerprint. */
export const CHARGE_ADJUSTMENT_SCOPE = "CHARGE_ADJUSTMENT_REQUEST" as const;

/** Stable error codes of the charge-adjustment workflow. */
export const CHARGE_ADJUSTMENT_ERROR_CODES = {
  NOT_FOUND: "CHARGE_ADJUSTMENT_NOT_FOUND",
  NOT_PENDING: "CHARGE_ADJUSTMENT_NOT_PENDING",
  NOT_AVAILABLE: "CHARGE_ADJUSTMENT_NOT_AVAILABLE",
  EXCEEDS_UNCOLLECTED: "CHARGE_ADJUSTMENT_EXCEEDS_UNCOLLECTED",
  REQUEST_CONFLICT: "CHARGE_ADJUSTMENT_REQUEST_CONFLICT",
  EVENT_SURCHARGE_NOT_FOUND: "EVENT_SURCHARGE_NOT_FOUND",
} as const;
