import { ORDER_CODE_MIN_DIGITS, ORDER_CODE_PREFIX } from "./orders.constants.ts";

/** One succeeded collection allocation with the refunds already completed against it. */
export type OrderAllocation = {
  amount: number;
  refundRequests: readonly { amount: number }[];
};

/** Everything that contributes money to one order. */
export type OrderAmountSources = {
  orderItems: readonly {
    quantity: number;
    cancelledQuantity: number;
    unitPrice: number;
  }[];
  eventSurcharges: readonly { amount: number }[];
  roomRentals: readonly { amount: number | null }[];
  paymentAllocations: readonly OrderAllocation[];
};

export type OrderAmountSummary = {
  itemsAmount: number;
  surchargeAmount: number;
  roomCharge: number;
  totalAmount: number;
  paidAmount: number;
  dueAmount: number;
};

/**
 * The authoritative three-source order breakdown: item lines net of cancelled
 * quantities, assigned event surcharges, and room rentals whose charge order is
 * this order. `paidAmount` is net succeeded collections allocated through any of
 * those sources, so `dueAmount` follows the same amount the order charges.
 */
export function summarizeOrderAmounts(
  sources: OrderAmountSources,
): OrderAmountSummary {
  const itemsAmount = sources.orderItems.reduce(
    (total, item) =>
      total + (item.quantity - item.cancelledQuantity) * item.unitPrice,
    0,
  );
  const surchargeAmount = sources.eventSurcharges.reduce(
    (total, surcharge) => total + surcharge.amount,
    0,
  );
  const roomCharge = sources.roomRentals.reduce(
    (total, rental) => total + (rental.amount ?? 0),
    0,
  );
  const netCollected = sources.paymentAllocations.reduce(
    (total, allocation) =>
      total +
      allocation.amount -
      allocation.refundRequests.reduce(
        (refunded, refund) => refunded + refund.amount,
        0,
      ),
    0,
  );
  const totalAmount = itemsAmount + surchargeAmount + roomCharge;
  const paidAmount = Math.max(0, netCollected);
  return {
    itemsAmount,
    surchargeAmount,
    roomCharge,
    totalAmount,
    paidAmount,
    dueAmount: Math.max(0, totalAmount - paidAmount),
  };
}

/** Public order code, matching the preparation queue's `DH` plus zero-padded identifier. */
export function formatOrderCode(orderId: number): string {
  return ORDER_CODE_PREFIX + String(orderId).padStart(ORDER_CODE_MIN_DIGITS, "0");
}
