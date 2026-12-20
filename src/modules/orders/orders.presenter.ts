import { formatOrderCode } from "../../common/utils/order-code.ts";
import type { OrderDetailRecord } from "./orders.repository.ts";
import { summarizeOrderAmounts } from "./orders.summary.ts";

/**
 * The state of one line, derived from its counts: a fully cancelled line is
 * CANCELLED, a line with units still waiting is PENDING, and a fully prepared
 * line is PREPARED. Orders carry no delivery state.
 */
function lineStatus(
  quantity: number,
  preparedQuantity: number,
  cancelledQuantity: number,
  remainingQuantity: number,
): "PENDING" | "PREPARED" | "CANCELLED" {
  if (cancelledQuantity === quantity) return "CANCELLED";
  if (remainingQuantity > 0) return "PENDING";
  return "PREPARED";
}

export function presentOrderLine(
  item: OrderDetailRecord["order"]["orderItems"][number],
) {
  const remainingQuantity =
    item.quantity - item.preparedQuantity - item.cancelledQuantity;
  return {
    id: item.id,
    menuItemId: item.menuItemId,
    menuItemName: item.menuItem.name,
    quantity: item.quantity,
    preparedQuantity: item.preparedQuantity,
    cancelledQuantity: item.cancelledQuantity,
    remainingQuantity,
    status: lineStatus(
      item.quantity,
      item.preparedQuantity,
      item.cancelledQuantity,
      remainingQuantity,
    ),
    unitPrice: item.unitPrice,
    lineTotal: (item.quantity - item.cancelledQuantity) * item.unitPrice,
    notes: item.notes,
    createdAt: item.createdAt.toISOString(),
  };
}

/**
 * The order read view. Monetary fields come from the same snapshot as the lines
 * they summarize, so the breakdown can never disagree with the returned items:
 * a zero-item fee-only or room-only order reports empty items with its non-item
 * amounts intact.
 */
export function presentOrder(record: OrderDetailRecord) {
  const { order, paymentAllocations } = record;
  return {
    id: order.id,
    code: formatOrderCode(order.id),
    serviceType: order.serviceType,
    status: order.status,
    diningTableId: order.diningTableId,
    roomRentalId: order.roomRentalId,
    createdInShiftId: order.createdInShiftId,
    createdAt: order.createdAt.toISOString(),
    updatedAt: order.updatedAt.toISOString(),
    ...summarizeOrderAmounts({
      orderItems: order.orderItems,
      eventSurcharges: order.eventSurcharges,
      roomRentals: order.roomRentals,
      paymentAllocations,
    }),
    surcharges: order.eventSurcharges.map((surcharge) => ({
      id: surcharge.id,
      amount: surcharge.amount,
    })),
    roomCharges: order.roomRentals.map((rental) => ({
      rentalId: rental.id,
      roomId: rental.roomId,
      amount: rental.amount ?? 0,
    })),
    items: order.orderItems.map(presentOrderLine),
  };
}
