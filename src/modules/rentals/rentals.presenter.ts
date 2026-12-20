import { bookingCodeFor } from "../bookings/bookings.public.ts";
import {
  formatOrderCode,
  type RentalChainOrderSummary,
} from "../orders/orders.public.ts";
import {
  billRental,
  deriveAllowedActions,
  deriveReadyBlockers,
  deriveRentalEndReason,
  deriveRentalStatus,
  estimateRentalAmount,
  isRentalOverstay,
  type RentalBilling,
  type RentalSnapshot,
} from "./rentals.billing.ts";
import type { RentalDetailChain } from "./rentals.repository.ts";
import type { RoomRentalDto } from "./rentals.schema.ts";

function pickDisplayOrder(
  roomChargeOrderId: number | null,
  chainOrders: readonly RentalChainOrderSummary[],
): RentalChainOrderSummary | null {
  if (roomChargeOrderId !== null) {
    const linked = chainOrders.find((order) => order.id === roomChargeOrderId);
    if (linked !== undefined) return linked;
  }
  const openOrder = chainOrders.find((order) => order.status === "OPEN");
  if (openOrder !== undefined) return openOrder;
  return chainOrders.at(-1) ?? null;
}

function toOrderDto(
  order: RentalChainOrderSummary | null,
): RoomRentalDto["order"] {
  if (order === null) return null;
  return {
    id: order.id,
    code: formatOrderCode(order.id),
    status: order.status,
    roomCharge: order.roomCharge,
    itemsAmount: order.itemsAmount,
    paidAmount: order.paidAmount,
    total: order.totalAmount,
  };
}

/** Projects a loaded rental, its chain orders, and action eligibility into the API DTO. */
export function presentRoomRental(
  detail: RentalDetailChain,
  chainOrders: readonly RentalChainOrderSummary[],
  options: { now: Date; canExtend: boolean; canMove: boolean },
): RoomRentalDto {
  const { rental, movedFromRentalId, movedToRentalId } = detail;
  const snapshot: RentalSnapshot = {
    hourlyRate: rental.hourlyRate,
    minimumDurationMinutes: rental.minimumDurationMinutes,
    roundingBlockMinutes: rental.roundingMinutes,
  };
  const status = deriveRentalStatus({
    checkedOutAt: rental.checkedOutAt,
    readyConfirmedAt: rental.readyConfirmedAt,
  });
  const endReason = deriveRentalEndReason({
    checkedOutAt: rental.checkedOutAt,
    movedToRentalId,
  });
  const overstay = isRentalOverstay({
    status,
    expectedCheckoutAt: rental.expectedCheckoutAt,
    now: options.now,
  });

  let billing: RentalBilling | null = null;
  let estimatedAmount: number;
  if (rental.checkedOutAt !== null && endReason !== null) {
    const computed = billRental({
      checkedInAt: rental.checkedInAt,
      checkedOutAt: rental.checkedOutAt,
      snapshot,
      endReason,
    });
    billing = {
      actualMinutes: computed.actualMinutes,
      billableMinutes: computed.billableMinutes,
      amount: rental.amount ?? computed.amount,
    };
    estimatedAmount = billing.amount;
  } else {
    estimatedAmount = estimateRentalAmount(
      snapshot,
      rental.checkedInAt,
      rental.expectedCheckoutAt,
      options.now,
    );
  }

  const readyBlockers = deriveReadyBlockers({
    status,
    endReason,
    chainOrders,
  });
  const allowedActions = deriveAllowedActions({
    status,
    endReason,
    readyBlockers,
    canExtend: options.canExtend,
    canMove: options.canMove,
  });
  const displayOrder = pickDisplayOrder(rental.roomChargeOrderId, chainOrders);

  return {
    id: rental.id,
    room: {
      id: rental.room.id,
      code: rental.room.code,
      name: rental.room.name,
    },
    booking:
      rental.roomBooking === null
        ? null
        : {
            id: rental.roomBooking.id,
            code: bookingCodeFor(rental.roomBooking.id),
          },
    checkInType: rental.roomBookingId === null ? "WALK_IN" : "BOOKED",
    contactName: rental.contactName ?? rental.roomBooking?.contactName ?? "",
    phone: rental.phone ?? rental.roomBooking?.phone ?? "",
    guestCount: rental.guestCount,
    checkedInAt: rental.checkedInAt.toISOString(),
    expectedCheckoutAt: rental.expectedCheckoutAt.toISOString(),
    checkedOutAt: rental.checkedOutAt?.toISOString() ?? null,
    snapshot,
    status,
    endReason,
    movedFromRentalId,
    movedToRentalId,
    overstay,
    estimatedAmount,
    billing,
    order: toOrderDto(displayOrder),
    readyBlockers,
    allowedActions,
  };
}
