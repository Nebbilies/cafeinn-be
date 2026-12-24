import { pageOffset } from "../../common/pagination.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { Prisma } from "../../generated/prisma/client.ts";
import type { ChargeAdjustmentStatus } from "../../generated/prisma/enums.ts";
import { CHARGE_ADJUSTMENT_RESERVING_STATUSES } from "./charge-adjustments.constants.ts";
import type { ChargeAdjustmentListQuery } from "./charge-adjustments.schema.ts";

const chargeAdjustmentFields = {
  id: true,
  eventSurchargeId: true,
  roomRentalId: true,
  reductionAmount: true,
  reason: true,
  status: true,
  requestedById: true,
  reviewerId: true,
  approvalBasis: true,
  reviewedAt: true,
  createdAt: true,
  updatedAt: true,
  requestedBy: { select: { id: true, fullName: true } },
  reviewer: { select: { id: true, fullName: true } },
  eventSurcharge: { select: { id: true, amount: true, orderId: true } },
  roomRental: {
    select: { id: true, amount: true, roomChargeOrderId: true },
  },
} as const;

export type ChargeAdjustmentRow = Prisma.ChargeAdjustmentRequestGetPayload<{
  select: typeof chargeAdjustmentFields;
}>;

export type ChargeAdjustmentReplayRow = ChargeAdjustmentRow & {
  requestFingerprint: string | null;
};

/** One request row with its target source and both employee references. */
export function findChargeAdjustment(
  tx: Transaction,
  requestId: number,
): Promise<ChargeAdjustmentRow | null> {
  return tx.chargeAdjustmentRequest.findUnique({
    where: { id: requestId },
    select: chargeAdjustmentFields,
  });
}

/** One request row of an already used request key, with its stored fingerprint. */
export function findChargeAdjustmentByRequestKey(
  tx: Transaction,
  requestKey: string,
): Promise<ChargeAdjustmentReplayRow | null> {
  return tx.chargeAdjustmentRequest.findUnique({
    where: { requestKey },
    select: { ...chargeAdjustmentFields, requestFingerprint: true },
  });
}

/**
 * Page of adjustment requests, newest first by creation time with the ID as a
 * unique tie-breaker, plus the total of all recorded requests.
 */
export async function findChargeAdjustmentPage(
  tx: Transaction,
  query: ChargeAdjustmentListQuery,
) {
  const rows = await tx.chargeAdjustmentRequest.findMany({
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: pageOffset(query),
    take: query.pageSize,
    select: chargeAdjustmentFields,
  });
  const count = await tx.chargeAdjustmentRequest.count();
  return { rows, count };
}

export type LockedChargeAdjustment = {
  id: number;
  eventSurchargeId: number | null;
  roomRentalId: number | null;
  reductionAmount: number;
  status: ChargeAdjustmentStatus;
};

type RawLockedChargeAdjustment = {
  id: number | bigint;
  eventSurchargeId: number | bigint | null;
  roomRentalId: number | bigint | null;
  reductionAmount: number | bigint;
  status: ChargeAdjustmentStatus;
};

/** Lock one adjustment request row so only one decision can be recorded. */
export async function lockChargeAdjustment(
  tx: Transaction,
  requestId: number,
): Promise<LockedChargeAdjustment | null> {
  const [row] = await tx.$queryRaw<RawLockedChargeAdjustment[]>`
    SELECT id,
           event_surcharge_id AS eventSurchargeId,
           room_rental_id AS roomRentalId,
           reduction_amount AS reductionAmount,
           status
    FROM charge_adjustment_requests
    WHERE id = ${requestId}
    FOR UPDATE`;
  if (row === undefined) return null;
  return {
    id: Number(row.id),
    eventSurchargeId:
      row.eventSurchargeId === null ? null : Number(row.eventSurchargeId),
    roomRentalId:
      row.roomRentalId === null ? null : Number(row.roomRentalId),
    reductionAmount: Number(row.reductionAmount),
    status: row.status,
  };
}

type ChargeAdjustmentSourceFilter = {
  eventSurchargeId: number | null;
  roomRentalId: number | null;
};

function reservingWhere(
  source: ChargeAdjustmentSourceFilter,
): Prisma.ChargeAdjustmentRequestWhereInput {
  return {
    status: { in: [...CHARGE_ADJUSTMENT_RESERVING_STATUSES] },
    ...(source.eventSurchargeId === null
      ? { roomRentalId: source.roomRentalId }
      : { eventSurchargeId: source.eventSurchargeId }),
  };
}

/** Reduction still held by pending requests against one target source. */
export async function sumPendingReductions(
  tx: Transaction,
  source: ChargeAdjustmentSourceFilter,
): Promise<number> {
  const result = await tx.chargeAdjustmentRequest.aggregate({
    where: reservingWhere(source),
    _sum: { reductionAmount: true },
  });
  return result._sum.reductionAmount ?? 0;
}

export type InsertChargeAdjustmentInput = {
  eventSurchargeId: number | null;
  roomRentalId: number | null;
  reductionAmount: number;
  reason: string;
  requestedById: number;
  requestKey: string | null;
  requestFingerprint: string | null;
};

export function insertChargeAdjustment(
  tx: Transaction,
  input: InsertChargeAdjustmentInput,
): Promise<ChargeAdjustmentRow> {
  return tx.chargeAdjustmentRequest.create({
    data: { ...input, status: "PENDING_APPROVAL" },
    select: chargeAdjustmentFields,
  });
}

export type DecideChargeAdjustmentInput = {
  requestId: number;
  status: Extract<ChargeAdjustmentStatus, "APPROVED" | "REJECTED">;
  reviewerId: number;
  approvalBasis: string;
  reviewedAt: Date;
};

/** Record the final decision of one locked adjustment request. */
export function decideChargeAdjustment(
  tx: Transaction,
  input: DecideChargeAdjustmentInput,
): Promise<ChargeAdjustmentRow> {
  return tx.chargeAdjustmentRequest.update({
    where: { id: input.requestId },
    data: {
      status: input.status,
      reviewerId: input.reviewerId,
      approvalBasis: input.approvalBasis,
      reviewedAt: input.reviewedAt,
    },
    select: chargeAdjustmentFields,
  });
}
