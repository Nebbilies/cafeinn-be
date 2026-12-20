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
  refundedAmount: number;
  dueAmount: number;
};

/**
 * Confirmed collections settle the order. Completed refunds are reported separately
 * so that refunding a settled charge never makes it collectible again.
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
  const paidAmount = sources.paymentAllocations.reduce(
    (total, allocation) => total + allocation.amount,
    0,
  );
  const refundedAmount = sources.paymentAllocations.reduce(
    (total, allocation) =>
      total + allocation.refundRequests.reduce((sum, refund) => sum + refund.amount, 0),
    0,
  );
  const totalAmount = itemsAmount + surchargeAmount + roomCharge;
  return {
    itemsAmount,
    surchargeAmount,
    roomCharge,
    totalAmount,
    paidAmount,
    refundedAmount,
    dueAmount: Math.max(0, totalAmount - paidAmount),
  };
}
