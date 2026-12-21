import { ApiError } from "../../common/api-error.ts";
import { MAX_UNSIGNED_INT } from "../../common/constants/database-limits.constants.ts";
import {
  MILLISECONDS_PER_MINUTE,
  VIETNAM_OFFSET,
} from "../../common/constants/time.constants.ts";
import { vietnamDate } from "../../common/utils/time-interval.ts";
import type { OrderStatus } from "../../generated/prisma/enums.ts";
import { ROOM_DAY_END_TIME, ROOM_SLOT_MINUTES } from "../rooms/rooms.public.ts";
import type {
  RentalAllowedAction,
  RentalEndReason,
  RentalReadyBlocker,
  RoomRentalStatus,
} from "./rentals.constants.ts";

/** Price and billing-rule snapshot captured at check-in and carried over on transfer. */
export type RentalSnapshot = {
  hourlyRate: number;
  minimumDurationMinutes: number;
  roundingBlockMinutes: number;
};

/** Computed or persisted billing breakdown of one rental segment. */
export type RentalBilling = {
  actualMinutes: number;
  billableMinutes: number;
  amount: number;
};

/** Snapshot view of one stored rental row's price and rounding columns. */
export function rentalSnapshotFrom(row: {
  hourlyRate: number;
  minimumDurationMinutes: number;
  roundingMinutes: number;
}): RentalSnapshot {
  return {
    hourlyRate: row.hourlyRate,
    minimumDurationMinutes: row.minimumDurationMinutes,
    roundingBlockMinutes: row.roundingMinutes,
  };
}

/** Minimal order view needed to evaluate room readiness blockers. */
export type ReadyBlockerOrder = {
  status: OrderStatus;
  dueAmount: number;
  items: readonly {
    quantity: number;
    preparedQuantity: number;
    cancelledQuantity: number;
  }[];
};

const SLOT_DURATION_MS = ROOM_SLOT_MINUTES * MILLISECONDS_PER_MINUTE;

/** Closing instant (23:00 Asia/Ho_Chi_Minh) of the rental's check-in day. */
export function rentalClosingInstant(checkedInAt: Date): Date {
  return new Date(`${vietnamDate(checkedInAt)}T${ROOM_DAY_END_TIME}:00${VIETNAM_OFFSET}`);
}

/** Whether `instant` lies on an exact 30-minute boundary. */
export function isOnHalfHourGrid(instant: Date): boolean {
  return instant.getTime() % SLOT_DURATION_MS === 0;
}

/**
 * Authoritative study-room rental billing formula:
 * - `actualMinutes` = whole minutes elapsed, seconds dropped (`CHECKOUT_FAILED` when `checkedOutAt <= checkedInAt`).
 * - `CHECKED_OUT` applies `minimumDurationMinutes`; `MOVED` applies no minimum.
 * - `billableMinutes` rounds up to the next `roundingBlockMinutes` multiple.
 * - `amount` = `floor((hourlyRate * billableMinutes + 30) / 60)` (integer half-up once on the total).
 */
export function billRental(input: {
  checkedInAt: Date;
  checkedOutAt: Date;
  snapshot: RentalSnapshot;
  endReason: RentalEndReason;
}): RentalBilling {
  const elapsedMs = input.checkedOutAt.getTime() - input.checkedInAt.getTime();
  // Reject non-positive intervals and NaN timestamps alike (<= 0 misses NaN).
  if (!(elapsedMs > 0)) { // NOSONAR
    throw new ApiError(409, "CHECKOUT_FAILED", "Checkout must be later than check-in.");
  }
  const actualMinutes = Math.floor(elapsedMs / MILLISECONDS_PER_MINUTE);
  const chargedMinutes =
    input.endReason === "CHECKED_OUT"
      ? Math.max(actualMinutes, input.snapshot.minimumDurationMinutes)
      : actualMinutes;
  const billableMinutes =
    Math.ceil(chargedMinutes / input.snapshot.roundingBlockMinutes) *
    input.snapshot.roundingBlockMinutes;
  const amount = Math.floor((input.snapshot.hourlyRate * billableMinutes + 30) / 60);
  return { actualMinutes, billableMinutes, amount };
}

/** Validates a computed room charge before storing it in the rental's unsigned INT column. */
export function assertRentalAmountWithinLimit(amount: number): void {
  if (amount > MAX_UNSIGNED_INT) {
    throw new ApiError(400, "INVALID_INPUT", "Rental amount exceeds the maximum supported amount.");
  }
}

/** Charge estimate for an active rental at `max(expectedCheckoutAt, now)`. */
export function estimateRentalAmount(
  snapshot: RentalSnapshot,
  checkedInAt: Date,
  expectedCheckoutAt: Date,
  now: Date,
): number {
  // Math.max coerces Date operands to numbers and returns a number, so the ternary keeps the Date type.
  const targetEnd = expectedCheckoutAt > now ? expectedCheckoutAt : now; // NOSONAR
  return billRental({
    checkedInAt,
    checkedOutAt: targetEnd,
    snapshot,
    endReason: "CHECKED_OUT",
  }).amount;
}

/**
 * Snapshot carried onto the replacement rental after a transfer: preserves
 * `hourlyRate` and `roundingBlockMinutes`, and carries only the remaining minimum.
 */
export function carryOverSnapshot(
  snapshot: RentalSnapshot,
  movedBilling: Pick<RentalBilling, "billableMinutes">,
): RentalSnapshot {
  return {
    hourlyRate: snapshot.hourlyRate,
    roundingBlockMinutes: snapshot.roundingBlockMinutes,
    minimumDurationMinutes: Math.max(
      0,
      snapshot.minimumDurationMinutes - movedBilling.billableMinutes,
    ),
  };
}

/** Derived rental status from `checkedOutAt` and `readyConfirmedAt`. */
export function deriveRentalStatus(input: {
  checkedOutAt: Date | null;
  readyConfirmedAt: Date | null;
}): RoomRentalStatus {
  if (input.readyConfirmedAt !== null) return "COMPLETED";
  if (input.checkedOutAt !== null) return "CHECKED_OUT";
  return "IN_USE";
}

/** Derived end reason from `checkedOutAt` and whether the rental has a transfer successor. */
export function deriveRentalEndReason(input: {
  checkedOutAt: Date | null;
  movedToRentalId: number | null;
}): RentalEndReason | null {
  if (input.checkedOutAt === null) return null;
  return input.movedToRentalId === null ? "CHECKED_OUT" : "MOVED";
}

/** Whether an active rental has passed its expected checkout instant. */
export function isRentalOverstay(input: {
  status: RoomRentalStatus;
  expectedCheckoutAt: Date;
  now: Date;
}): boolean {
  return input.status === "IN_USE" && input.now > input.expectedCheckoutAt;
}

/**
 * Readiness blockers for a `CHECKED_OUT` rental ended by `CHECKED_OUT`.
 * Inspects every non-cancelled order in the rental's transfer chain.
 * Rentals ended by `MOVED`, active rentals, and completed rentals have no blockers.
 */
export function deriveReadyBlockers(input: {
  status: RoomRentalStatus;
  endReason: RentalEndReason | null;
  chainOrders: readonly ReadyBlockerOrder[];
}): RentalReadyBlocker[] {
  if (input.status !== "CHECKED_OUT" || input.endReason === "MOVED") {
    return [];
  }
  const activeOrders = input.chainOrders.filter((order) => order.status !== "CANCELLED");
  const blockers: RentalReadyBlocker[] = [];
  if (activeOrders.length === 0 || activeOrders.some((order) => order.dueAmount > 0)) {
    blockers.push("ORDER_UNPAID");
  }
  const hasPendingItems = activeOrders.some((order) =>
    order.items.some(
      (item) => item.quantity > item.preparedQuantity + item.cancelledQuantity,
    ),
  );
  if (hasPendingItems) {
    blockers.push("ITEMS_PENDING");
  }
  return blockers;
}

/** Actions allowed for one rental in its current derived state. */
export function deriveAllowedActions(input: {
  status: RoomRentalStatus;
  endReason: RentalEndReason | null;
  readyBlockers: readonly RentalReadyBlocker[];
  canExtend: boolean;
  canMove: boolean;
}): RentalAllowedAction[] {
  if (input.status === "COMPLETED") return [];
  if (input.status === "CHECKED_OUT") {
    if (input.endReason === "MOVED") return ["CONFIRM_READY"];
    return input.readyBlockers.length === 0
      ? ["CHECK_OUT", "CONFIRM_READY"]
      : ["CHECK_OUT"];
  }
  const actions: RentalAllowedAction[] = [];
  if (input.canExtend) actions.push("EXTEND");
  if (input.canMove) actions.push("MOVE");
  actions.push("CHECK_OUT");
  return actions;
}
