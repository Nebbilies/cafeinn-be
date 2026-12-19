/** Bounded re-resolutions when a transfer checks a rental out between the chain read and its lock. */
export const MAX_ACTIVE_RENTAL_LOCK_ATTEMPTS = 3;

/** 409 when a rental transfer chain keeps moving past the bounded lock attempts. */
export const RENTAL_TRANSFER_CHANGED = "RENTAL_TRANSFER_CHANGED";
