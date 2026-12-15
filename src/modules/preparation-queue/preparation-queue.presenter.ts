import {
  ORDER_CODE_MIN_DIGITS,
  ORDER_CODE_PREFIX,
} from "./constants/preparation-queue.constants.ts";
import type {
  PreparationOrderRecord,
  PreparationQueueRow,
} from "./preparation-queue.repository.ts";
import { remainingQuantity } from "./utils/preparation-operation.ts";
import { preparationWaitFields } from "./utils/preparation-wait.ts";

type Item = PreparationOrderRecord["orderItems"][number];

function presentItem(item: Item) {
  const {
    id,
    quantity,
    preparedQuantity,
    cancelledQuantity,
    unitPrice,
    notes,
    menuItem,
    createdAt,
  } = item;
  const remaining = remainingQuantity(item);
  let status: "PENDING" | "CANCELLED" | "PREPARED" = "PREPARED";
  if (remaining > 0) status = "PENDING";
  if (cancelledQuantity === quantity) status = "CANCELLED";
  return {
    id,
    quantity,
    preparedQuantity,
    cancelledQuantity,
    minQuantity: preparedQuantity + cancelledQuantity,
    remainingQuantity: remaining,
    unitPrice,
    amount: (quantity - cancelledQuantity) * unitPrice,
    notes,
    menuItem,
    createdAt: createdAt.toISOString(),
    status,
  };
}

export function presentPreparationSummary(
  item: PreparationQueueRow,
  threshold: number,
) {
  return {
    ...item,
    pendingUnits: Number(item.pendingUnits),
    preparedUnits: Number(item.preparedUnits),
    ...preparationWaitFields(item.oldestPendingAt, threshold),
  };
}

export function presentPreparationDetail(
  order: PreparationOrderRecord & { status: "OPEN" | "PAID" },
  location: string | null,
  now: Date,
  threshold: number,
) {
  let oldestPendingAt: Date | null = null;
  let pendingUnits = 0;
  let preparedUnits = 0;
  const items: ReturnType<typeof presentItem>[] = [];
  for (const item of order.orderItems) {
    const presented = presentItem(item);
    pendingUnits += presented.remainingQuantity;
    preparedUnits += presented.preparedQuantity;
    if (
      presented.remainingQuantity > 0 &&
      (!oldestPendingAt || item.createdAt < oldestPendingAt)
    ) {
      oldestPendingAt = item.createdAt;
    }
    items.push(presented);
  }
  return {
    orderId: order.id,
    code:
      ORDER_CODE_PREFIX + String(order.id).padStart(ORDER_CODE_MIN_DIGITS, "0"),
    serviceType: order.serviceType,
    status: order.status,
    location,
    pendingUnits,
    preparedUnits,
    ...preparationWaitFields(oldestPendingAt, threshold),
    items,
    waitThresholdMinutes: threshold,
    createdAt: order.createdAt.toISOString(),
    serverTime: now.toISOString(),
  };
}
