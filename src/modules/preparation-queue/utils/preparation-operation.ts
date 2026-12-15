import { createHash } from "node:crypto";
import type { PrepareRequest } from "../preparation-queue.schema.ts";

type ItemQuantities = {
  quantity: number;
  preparedQuantity: number;
  cancelledQuantity: number;
};

export function remainingQuantity(item: ItemQuantities) {
  return item.quantity - item.preparedQuantity - item.cancelledQuantity;
}

function requestedQuantities(request: PrepareRequest) {
  if ("all" in request) return null;
  const totals = new Map<number, number>();
  for (const { orderItemId, quantity } of request.lines) {
    totals.set(orderItemId, (totals.get(orderItemId) ?? 0) + quantity);
  }
  return [...totals].sort(([left], [right]) => left - right);
}

export type RequestedQuantities = ReturnType<typeof requestedQuantities>;

export function describePreparationOperation(request: PrepareRequest) {
  const requested = requestedQuantities(request);
  const fingerprint = createHash("sha256")
    .update(JSON.stringify(requested))
    .digest("hex");
  return { requested, fingerprint };
}
