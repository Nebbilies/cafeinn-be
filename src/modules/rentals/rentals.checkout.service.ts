import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  openOrReuseRoomChargeOrder,
  readRentalChainOrders,
  type RentalChainOrderSummary,
} from "../orders/orders.public.ts";
import { assertRentalAmountWithinLimit, billRental, rentalSnapshotFrom } from "./rentals.billing.ts";
import type { CheckoutPreviewDto } from "./rentals.checkout.schema.ts";
import {
  RENTAL_ENTITY_TYPE,
  RENTALS_MANAGE_PERMISSION,
} from "./rentals.constants.ts";
import { lockRentalWithChain, readRentalChainIds } from "./rentals.public.ts";
import type { RoomRentalDto } from "./rentals.schema.ts";
import { loadRoomRentalDto } from "./rentals.service.ts";

const checkoutRentalFields = {
  id: true,
  roomChargeOrderId: true,
  checkedInAt: true,
  checkedOutAt: true,
  hourlyRate: true,
  minimumDurationMinutes: true,
  roundingMinutes: true,
} as const;

/**
 * The open order check-out will charge: the rental's own linked order when it is
 * still open, otherwise (when unlinked) the oldest open order already serving the
 * transfer chain. `null` means no open order is reused, so closed orders are never
 * folded into the preview.
 */
function resolveReusableOrder(
  roomChargeOrderId: number | null,
  chainOrders: readonly RentalChainOrderSummary[],
): RentalChainOrderSummary | null {
  if (roomChargeOrderId !== null) {
    const linked = chainOrders.find((order) => order.id === roomChargeOrderId);
    return linked?.status === "OPEN" ? linked : null;
  }
  return chainOrders.find((order) => order.status === "OPEN") ?? null;
}

/**
 * Informative server-time checkout breakdown for one `IN_USE` rental. Read-only:
 * nothing is locked or written, and a later confirmation always prices its own
 * server instant. The reusable open order contributes its existing room charges and item total.
 */
export function readCheckoutPreview(
  token: string,
  rentalId: number,
  now: Date = new Date(),
): Promise<CheckoutPreviewDto> {
  return transaction(async (tx) => {
    await authorize(tx, token, RENTALS_MANAGE_PERMISSION);
    const rental = await tx.roomRental.findUnique({
      where: { id: rentalId },
      select: checkoutRentalFields,
    });
    if (rental === null) throw new ApiError(404, "RENTAL_NOT_FOUND");
    if (rental.checkedOutAt !== null) {
      throw new ApiError(409, "RENTAL_NOT_IN_USE");
    }
    // Throws `409 CHECKOUT_FAILED` when the server time is not later than check-in.
    const billing = billRental({
      checkedInAt: rental.checkedInAt,
      checkedOutAt: now,
      snapshot: rentalSnapshotFrom(rental),
      endReason: "CHECKED_OUT",
    });
    const chainIds = await readRentalChainIds(tx, rental.id);
    const chainOrders = await readRentalChainOrders(tx, chainIds);
    const reusableOrder = resolveReusableOrder(
      rental.roomChargeOrderId,
      chainOrders,
    );
    const roomCharge = (reusableOrder?.roomCharge ?? 0) + billing.amount;
    const itemsAmount = reusableOrder?.itemsAmount ?? 0;
    return {
      at: now.toISOString(),
      actualMinutes: billing.actualMinutes,
      billableMinutes: billing.billableMinutes,
      roomCharge,
      itemsAmount,
      total: roomCharge + itemsAmount,
    };
  }, "RepeatableRead");
}

/**
 * Checks one study-room stay out at the server clock and records its room charge
 * exactly once.
 *
 * Lock order: `room_rentals` (rental + chain head in ascending ID order via
 * `lockRentalWithChain`) -> `orders` (via `openOrReuseRoomChargeOrder`) ->
 * `cashier_shifts` (shared lock only when a new order must be created).
 *
 * A rental already ended by checkout or transfer returns its stored result with
 * `200` and no write, so retries never recompute, move timestamps, or charge
 * twice. The billing amount is persisted before the order total is recalculated,
 * so the order counts this stay once. The order is never marked paid and the room
 * is never confirmed ready here.
 */
export function checkOutRoomRental(
  token: string,
  rentalId: number,
  now: Date = new Date(),
): Promise<RoomRentalDto> {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, RENTALS_MANAGE_PERMISSION);
    const { rental } = await lockRentalWithChain(tx, rentalId);
    if (rental.checkedOutAt !== null) {
      return loadRoomRentalDto(tx, rental.id, now);
    }
    // Throws `409 CHECKOUT_FAILED` when the server time is not later than check-in.
    const billing = billRental({
      checkedInAt: rental.checkedInAt,
      checkedOutAt: now,
      snapshot: rentalSnapshotFrom(rental),
      endReason: "CHECKED_OUT",
    });
    assertRentalAmountWithinLimit(billing.amount);
    await tx.roomRental.update({
      where: { id: rental.id },
      data: { checkedOutAt: now, amount: billing.amount },
      select: { id: true },
    });
    const order = await openOrReuseRoomChargeOrder(tx, {
      rentalId: rental.id,
      createdByEmployeeId: actor.id,
    });
    await audit(tx, {
      employeeId: actor.id,
      action: "ROOM_CHECKED_OUT",
      entityType: RENTAL_ENTITY_TYPE,
      entityKey: { id: rental.id },
      details: { amount: billing.amount, orderId: order.orderId },
    });
    return loadRoomRentalDto(tx, rental.id, now);
  });
}
