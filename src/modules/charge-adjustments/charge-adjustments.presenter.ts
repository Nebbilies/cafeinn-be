import { ApiError } from "../../common/api-error.ts";
import { formatOrderCode } from "../../common/utils/order-code.ts";
import type { ChargeAdjustmentRow } from "./charge-adjustments.repository.ts";
import type { ChargeAdjustmentOutput } from "./charge-adjustments.schema.ts";

/** Amount the target source currently bills, or `null` when it has no finalized amount. */
function sourceAmount(row: ChargeAdjustmentRow): number | null {
  if (row.eventSurchargeId !== null) return row.eventSurcharge?.amount ?? null;
  return row.roomRental?.amount ?? null;
}

/** Order that carries the target surcharge or room charge. */
function sourceOrderId(row: ChargeAdjustmentRow): number | null {
  if (row.eventSurchargeId !== null) {
    return row.eventSurcharge?.orderId ?? null;
  }
  return row.roomRental?.roomChargeOrderId ?? null;
}

/**
 * One adjustment request as clients read it: the targeted source, the amount it
 * bills, confirmed collections against it, and the recorded decision.
 */
export function presentChargeAdjustment(
  row: ChargeAdjustmentRow,
  collectedAmount: number,
): ChargeAdjustmentOutput {
  const orderId = sourceOrderId(row);
  if (orderId === null) {
    throw new ApiError(500, "INTERNAL_ERROR", "An unexpected error occurred.");
  }
  const amount = sourceAmount(row);
  if (amount === null) {
    throw new ApiError(500, "INTERNAL_ERROR", "An unexpected error occurred.");
  }
  return {
    id: row.id,
    source: row.eventSurchargeId === null ? "ROOM_RENTAL" : "EVENT_SURCHARGE",
    orderId,
    orderCode: formatOrderCode(orderId),
    eventSurchargeId: row.eventSurchargeId,
    roomRentalId: row.roomRentalId,
    amount,
    collectedAmount,
    reductionAmount: row.reductionAmount,
    reason: row.reason,
    status: row.status,
    requestedById: row.requestedById,
    requestedByName: row.requestedBy.fullName,
    reviewerId: row.reviewerId,
    reviewerName: row.reviewer?.fullName ?? null,
    approvalBasis: row.approvalBasis,
    reviewedAt: row.reviewedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
