import { formatOrderCode } from "../../common/utils/order-code.ts";
import type {
  OrderPaymentSourcesRecord,
  OrderSucceededAllocationRow,
} from "./payments.repository.ts";
import type { PaymentSourcesDto } from "./payments.schema.ts";

type SourceTotals = {
  collectedAmount: number;
  refundedAmount: number;
};

function addAllocation(target: SourceTotals, allocation: OrderSucceededAllocationRow): void {
  target.collectedAmount += allocation.amount;
  for (const refund of allocation.refundRequests) {
    target.refundedAmount += refund.amount;
  }
}

function getOrCreateTotals(map: Map<number, SourceTotals>, id: number): SourceTotals {
  const existing = map.get(id);
  if (existing !== undefined) return existing;
  const created: SourceTotals = { collectedAmount: 0, refundedAmount: 0 };
  map.set(id, created);
  return created;
}

/**
 * Compute per-source payable breakdowns in integer VND. Confirmed collections
 * reduce `dueAmount`; completed refunds are reported separately and never
 * re-open a settled source's due amount (matching `orders.summary.ts`).
 *
 * The order-level `dueAmount` sums the per-source dues so it stays consistent
 * with each source card even if an individual source were ever over-collected.
 */
export function summarizePaymentSources(
  record: OrderPaymentSourcesRecord,
): PaymentSourcesDto {
  const { order, allocations } = record;
  const itemTotals: SourceTotals = { collectedAmount: 0, refundedAmount: 0 };
  const surchargeTotals = new Map<number, SourceTotals>();
  const rentalTotals = new Map<number, SourceTotals>();

  for (const allocation of allocations) {
    if (allocation.orderId !== null) {
      addAllocation(itemTotals, allocation);
    } else if (allocation.eventSurchargeId !== null) {
      addAllocation(getOrCreateTotals(surchargeTotals, allocation.eventSurchargeId), allocation);
    } else if (allocation.roomRentalId !== null) {
      addAllocation(getOrCreateTotals(rentalTotals, allocation.roomRentalId), allocation);
    }
  }

  const itemsAmount = order.orderItems.reduce(
    (sum, item) => sum + (item.quantity - item.cancelledQuantity) * item.unitPrice,
    0,
  );
  const items = {
    source: "ORDER_ITEMS" as const,
    orderId: order.id,
    amount: itemsAmount,
    collectedAmount: itemTotals.collectedAmount,
    refundedAmount: itemTotals.refundedAmount,
    dueAmount: Math.max(0, itemsAmount - itemTotals.collectedAmount),
  };

  const eventSurcharges = order.eventSurcharges.map((surcharge) => {
    const totals = surchargeTotals.get(surcharge.id) ?? {
      collectedAmount: 0,
      refundedAmount: 0,
    };
    return {
      source: "EVENT_SURCHARGE" as const,
      eventSurchargeId: surcharge.id,
      checkInId: surcharge.checkInId,
      unitPrice: surcharge.unitPrice,
      amount: surcharge.amount,
      collectedAmount: totals.collectedAmount,
      refundedAmount: totals.refundedAmount,
      dueAmount: Math.max(0, surcharge.amount - totals.collectedAmount),
    };
  });

  const roomRentals = order.roomRentals.map((rental) => {
    const totals = rentalTotals.get(rental.id) ?? {
      collectedAmount: 0,
      refundedAmount: 0,
    };
    const amount = rental.amount ?? 0;
    return {
      source: "ROOM_RENTAL" as const,
      roomRentalId: rental.id,
      roomId: rental.roomId,
      checkedInAt: rental.checkedInAt.toISOString(),
      checkedOutAt: rental.checkedOutAt?.toISOString() ?? null,
      amount,
      collectedAmount: totals.collectedAmount,
      refundedAmount: totals.refundedAmount,
      dueAmount: Math.max(0, amount - totals.collectedAmount),
    };
  });

  const allSources = [items, ...eventSurcharges, ...roomRentals];
  const totalAmount = allSources.reduce((sum, source) => sum + source.amount, 0);
  const collectedAmount = allSources.reduce(
    (sum, source) => sum + source.collectedAmount,
    0,
  );
  const refundedAmount = allSources.reduce(
    (sum, source) => sum + source.refundedAmount,
    0,
  );
  const dueAmount = allSources.reduce((sum, source) => sum + source.dueAmount, 0);

  return {
    orderId: order.id,
    orderCode: formatOrderCode(order.id),
    status: order.status,
    serviceType: order.serviceType,
    currency: "VND",
    totalAmount,
    collectedAmount,
    refundedAmount,
    dueAmount,
    sources: {
      items,
      eventSurcharges,
      roomRentals,
    },
  };
}
