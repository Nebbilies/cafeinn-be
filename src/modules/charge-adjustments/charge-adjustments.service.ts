import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { pageResult } from "../../common/pagination.ts";
import { hashFingerprint } from "../../common/utils/fingerprint.ts";
import { isUniqueConflict } from "../../common/utils/prisma-errors.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import type { OrderStatus } from "../../generated/prisma/enums.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  findEventSurcharge,
  lockEventSurcharge,
  setEventSurchargeAmount,
} from "../event-admissions/event-admissions.public.ts";
import {
  lockOrderRows,
  markOrderPaid,
  recalculateOrderTotal,
} from "../orders/orders.public.ts";
import {
  readOrderPaymentDueSummary,
  readSettledPaidItems,
  sumConfirmedSourceCollections,
} from "../payments/payments.public.ts";
import { lockRental, updateRentalAmount } from "../rentals/rentals.public.ts";
import {
  CHARGE_ADJUSTMENT_ENTITY_TYPE,
  CHARGE_ADJUSTMENT_ERROR_CODES,
  CHARGE_ADJUSTMENTS_DECIDE_PERMISSION,
  CHARGE_ADJUSTMENTS_READ_PERMISSIONS,
  CHARGE_ADJUSTMENTS_REQUEST_PERMISSION,
  CHARGE_ADJUSTMENT_SCOPE,
} from "./charge-adjustments.constants.ts";
import { presentChargeAdjustment } from "./charge-adjustments.presenter.ts";
import {
  decideChargeAdjustment,
  findChargeAdjustment,
  findChargeAdjustmentByRequestKey,
  findChargeAdjustmentPage,
  insertChargeAdjustment,
  lockChargeAdjustment,
  sumPendingReductions,
  type ChargeAdjustmentRow,
} from "./charge-adjustments.repository.ts";
import type {
  ChargeAdjustmentCreationOutput,
  ChargeAdjustmentDecisionInput,
  ChargeAdjustmentListOutput,
  ChargeAdjustmentListQuery,
  ChargeAdjustmentOutput,
  ChargeAdjustmentRequestInput,
} from "./charge-adjustments.schema.ts";

type SourceKeys = {
  eventSurchargeId: number | null;
  roomRentalId: number | null;
};

type LockedAdjustmentTarget = SourceKeys & {
  orderId: number;
  orderStatus: OrderStatus;
  amount: number;
};

function sourceKind(target: SourceKeys): "EVENT_SURCHARGE" | "ROOM_RENTAL" {
  return target.eventSurchargeId === null ? "ROOM_RENTAL" : "EVENT_SURCHARGE";
}

/** Stable map key that keeps surcharge and rental IDs apart. */
function sourceKey(source: SourceKeys): string {
  return source.eventSurchargeId === null
    ? `rental:${source.roomRentalId}`
    : `surcharge:${source.eventSurchargeId}`;
}

/**
 * Stable SHA-256 of the canonical adjustment request. The request key is
 * excluded so a replay hashes identically, while the operation scope and every
 * billing field are included so the same key cannot carry another payload.
 */
export function chargeAdjustmentFingerprint(
  input: ChargeAdjustmentRequestInput,
): string {
  return hashFingerprint({
    operation: CHARGE_ADJUSTMENT_SCOPE,
    eventSurchargeId: input.eventSurchargeId ?? null,
    roomRentalId: input.roomRentalId ?? null,
    reductionAmount: input.reductionAmount,
    reason: input.reason,
  });
}

/**
 * Confirmed collection money already covering each of the given sources.
 * Sources without a confirmed collection are absent from the map.
 */
async function readCollectedAmounts(
  tx: Transaction,
  sources: readonly SourceKeys[],
): Promise<Map<string, number>> {
  const surchargeIds = sources.flatMap((source) =>
    source.eventSurchargeId === null ? [] : [source.eventSurchargeId],
  );
  const rentalIds = sources.flatMap((source) =>
    source.roomRentalId === null ? [] : [source.roomRentalId],
  );
  const totals = await sumConfirmedSourceCollections(tx, {
    eventSurchargeIds: [...new Set(surchargeIds)],
    roomRentalIds: [...new Set(rentalIds)],
  });
  const collected = new Map<string, number>();
  for (const id of surchargeIds) {
    collected.set(`surcharge:${id}`, totals.eventSurcharges.get(id) ?? 0);
  }
  for (const id of rentalIds) {
    collected.set(`rental:${id}`, totals.roomRentals.get(id) ?? 0);
  }
  return collected;
}

async function readCollectedAmount(
  tx: Transaction,
  source: SourceKeys,
): Promise<number> {
  const collected = await readCollectedAmounts(tx, [source]);
  return collected.get(sourceKey(source)) ?? 0;
}

function collectedFor(
  collected: ReadonlyMap<string, number>,
  row: SourceKeys,
): number {
  return collected.get(sourceKey(row)) ?? 0;
}

/** Lock the target order row, reporting a disappeared order with `404 ORDER_NOT_FOUND`. */
async function lockTargetOrder(
  tx: Transaction,
  orderId: number,
): Promise<OrderStatus> {
  const [order] = await lockOrderRows(tx, [orderId]);
  if (order === undefined) throw new ApiError(404, "ORDER_NOT_FOUND");
  return order.status;
}

function assertOrderNotCancelled(orderStatus: OrderStatus): void {
  if (orderStatus === "CANCELLED") {
    throw new ApiError(
      409,
      "ORDER_CANCELLED",
      "Charge adjustments cannot be requested or approved on a cancelled order.",
    );
  }
}

/**
 * Lock a surcharge target after its order. A collection writes an allocation
 * whose foreign key briefly locks the surcharge row, so the order lock must come
 * first to keep one direction for every money write on the order.
 *
 * A surcharge is created once by admission and never reassigned to another
 * order, so the order resolved before locking stays authoritative.
 */
async function lockSurchargeTarget(
  tx: Transaction,
  surchargeId: number,
): Promise<LockedAdjustmentTarget> {
  const located = await findEventSurcharge(tx, surchargeId);
  if (located === null) {
    throw new ApiError(
      404,
      CHARGE_ADJUSTMENT_ERROR_CODES.EVENT_SURCHARGE_NOT_FOUND,
    );
  }
  if (located.orderId === null) {
    throw new ApiError(
      409,
      CHARGE_ADJUSTMENT_ERROR_CODES.NOT_AVAILABLE,
      "The event surcharge is not billed on an order.",
    );
  }
  const orderStatus = await lockTargetOrder(tx, located.orderId);
  const surcharge = await lockEventSurcharge(tx, surchargeId);
  if (surcharge === null) {
    throw new ApiError(
      404,
      CHARGE_ADJUSTMENT_ERROR_CODES.EVENT_SURCHARGE_NOT_FOUND,
    );
  }
  return {
    eventSurchargeId: surcharge.id,
    roomRentalId: null,
    orderId: located.orderId,
    orderStatus,
    amount: surcharge.amount,
  };
}

/**
 * Lock a rental target before its order, matching collection and order entry,
 * which always lock room rentals ahead of the order that charges them.
 */
async function lockRentalTarget(
  tx: Transaction,
  rentalId: number,
): Promise<LockedAdjustmentTarget> {
  const rental = await lockRental(tx, rentalId);
  if (rental.amount === null || rental.roomChargeOrderId === null) {
    throw new ApiError(
      409,
      CHARGE_ADJUSTMENT_ERROR_CODES.NOT_AVAILABLE,
      "The room rental charge is not finalized on an order.",
    );
  }
  const orderStatus = await lockTargetOrder(tx, rental.roomChargeOrderId);
  return {
    eventSurchargeId: null,
    roomRentalId: rental.id,
    orderId: rental.roomChargeOrderId,
    orderStatus,
    amount: rental.amount,
  };
}

function lockTarget(
  tx: Transaction,
  source: SourceKeys,
): Promise<LockedAdjustmentTarget> {
  if (source.eventSurchargeId !== null) {
    return lockSurchargeTarget(tx, source.eventSurchargeId);
  }
  if (source.roomRentalId !== null) {
    return lockRentalTarget(tx, source.roomRentalId);
  }
  throw new ApiError(500, "INTERNAL_ERROR", "An unexpected error occurred.");
}

async function writeTargetAmount(
  tx: Transaction,
  target: LockedAdjustmentTarget,
  amount: number,
): Promise<void> {
  if (target.eventSurchargeId !== null) {
    await setEventSurchargeAmount(tx, target.eventSurchargeId, amount);
    return;
  }
  if (target.roomRentalId === null) {
    throw new ApiError(500, "INTERNAL_ERROR", "An unexpected error occurred.");
  }
  await updateRentalAmount(tx, target.roomRentalId, amount);
}

async function presentRow(
  tx: Transaction,
  row: ChargeAdjustmentRow,
): Promise<ChargeAdjustmentOutput> {
  return presentChargeAdjustment(row, await readCollectedAmount(tx, row));
}

async function loadReplay(
  tx: Transaction,
  input: ChargeAdjustmentRequestInput,
  fingerprint: string,
): Promise<ChargeAdjustmentCreationOutput | null> {
  if (input.requestKey === undefined) return null;
  const existing = await findChargeAdjustmentByRequestKey(tx, input.requestKey);
  if (existing === null) return null;
  if (existing.requestFingerprint !== fingerprint) {
    throw new ApiError(
      409,
      CHARGE_ADJUSTMENT_ERROR_CODES.REQUEST_CONFLICT,
      "The request key was already used with a different payload.",
    );
  }
  return {
    ...(await presentRow(tx, existing)),
    replayed: true,
  };
}

async function runWithReplay(
  create: () => Promise<ChargeAdjustmentCreationOutput>,
  replay: () => Promise<ChargeAdjustmentCreationOutput | null>,
): Promise<ChargeAdjustmentCreationOutput> {
  try {
    return await create();
  } catch (error) {
    if (!isUniqueConflict(error)) throw error;
    const committed = await replay();
    if (committed !== null) return committed;
    throw error;
  }
}

async function createAdjustmentRequest(
  tx: Transaction,
  token: string,
  input: ChargeAdjustmentRequestInput,
  fingerprint: string,
): Promise<ChargeAdjustmentCreationOutput> {
  const actor = await authorize(
    tx,
    token,
    CHARGE_ADJUSTMENTS_REQUEST_PERMISSION,
  );
  const earlyReplay = await loadReplay(tx, input, fingerprint);
  if (earlyReplay !== null) return earlyReplay;

  const target = await lockTarget(tx, {
    eventSurchargeId: input.eventSurchargeId ?? null,
    roomRentalId: input.roomRentalId ?? null,
  });
  const lockedReplay = await loadReplay(tx, input, fingerprint);
  if (lockedReplay !== null) return lockedReplay;
  assertOrderNotCancelled(target.orderStatus);

  const collectedAmount = await readCollectedAmount(tx, target);
  const pendingReduction = await sumPendingReductions(tx, target);
  const uncollectedDue = Math.max(
    0,
    target.amount - collectedAmount - pendingReduction,
  );
  if (input.reductionAmount > uncollectedDue) {
    throw new ApiError(
      409,
      CHARGE_ADJUSTMENT_ERROR_CODES.EXCEEDS_UNCOLLECTED,
      "The reduction exceeds what is still uncollected on the target source.",
    );
  }

  const row = await insertChargeAdjustment(tx, {
    eventSurchargeId: target.eventSurchargeId,
    roomRentalId: target.roomRentalId,
    reductionAmount: input.reductionAmount,
    reason: input.reason,
    requestedById: actor.id,
    requestKey: input.requestKey ?? null,
    requestFingerprint: input.requestKey === undefined ? null : fingerprint,
  });
  await audit(tx, {
    action: "RECORD_CREATED",
    entityType: CHARGE_ADJUSTMENT_ENTITY_TYPE,
    entityKey: { id: row.id },
    employeeId: actor.id,
    details: {
      source: sourceKind(target),
      eventSurchargeId: target.eventSurchargeId,
      roomRentalId: target.roomRentalId,
      orderId: target.orderId,
      sourceAmount: target.amount,
      collectedAmount,
      reductionAmount: input.reductionAmount,
      reason: input.reason,
    },
  });
  return { ...presentChargeAdjustment(row, collectedAmount), replayed: false };
}

function loadReplayAfterConflict(
  token: string,
  input: ChargeAdjustmentRequestInput,
  fingerprint: string,
): Promise<ChargeAdjustmentCreationOutput | null> {
  return transaction(async (tx) => {
    await authorize(tx, token, CHARGE_ADJUSTMENTS_REQUEST_PERMISSION);
    return loadReplay(tx, input, fingerprint);
  });
}

/**
 * Record a pre-collection waiver or reduction against exactly one event
 * surcharge or finalized room rental charge. Requires `refunds.request`.
 * Repeating the same request key and payload replays the committed request; the
 * same key with a different payload is rejected with
 * `409 CHARGE_ADJUSTMENT_REQUEST_CONFLICT`.
 */
export function requestChargeAdjustment(
  token: string,
  input: ChargeAdjustmentRequestInput,
): Promise<ChargeAdjustmentCreationOutput> {
  const fingerprint = chargeAdjustmentFingerprint(input);
  return runWithReplay(
    () =>
      transaction((tx) => createAdjustmentRequest(tx, token, input, fingerprint)),
    () => loadReplayAfterConflict(token, input, fingerprint),
  );
}

async function approveAdjustmentRequest(
  tx: Transaction,
  token: string,
  requestId: number,
  input: ChargeAdjustmentDecisionInput,
): Promise<ChargeAdjustmentOutput> {
  const actor = await authorize(tx, token, CHARGE_ADJUSTMENTS_DECIDE_PERMISSION);
  const located = await findChargeAdjustment(tx, requestId);
  if (located === null) {
    throw new ApiError(404, CHARGE_ADJUSTMENT_ERROR_CODES.NOT_FOUND);
  }
  const target = await lockTarget(tx, located);
  const request = await lockChargeAdjustment(tx, requestId);
  if (request === null) {
    throw new ApiError(404, CHARGE_ADJUSTMENT_ERROR_CODES.NOT_FOUND);
  }
  if (request.status !== "PENDING_APPROVAL") {
    throw new ApiError(
      409,
      CHARGE_ADJUSTMENT_ERROR_CODES.NOT_PENDING,
      "This adjustment request already has a final decision.",
    );
  }
  assertOrderNotCancelled(target.orderStatus);

  const collectedAmount = await readCollectedAmount(tx, target);
  const adjustedAmount = target.amount - request.reductionAmount;
  if (adjustedAmount < collectedAmount) {
    throw new ApiError(
      409,
      CHARGE_ADJUSTMENT_ERROR_CODES.EXCEEDS_UNCOLLECTED,
      "A confirmed collection now covers more than the adjusted amount.",
    );
  }

  await writeTargetAmount(tx, target, adjustedAmount);
  const recalculated = await recalculateOrderTotal(tx, target.orderId);
  const paymentDue = await readOrderPaymentDueSummary(tx, target.orderId);
  const settledHere =
    recalculated.status === "OPEN" &&
    recalculated.paidAmount > 0 &&
    paymentDue?.allSourcesSettled === true;
  const transitionedToPaid =
    settledHere && (await markOrderPaid(tx, target.orderId));
  const orderStatus = transitionedToPaid
    ? ("PAID" as const)
    : recalculated.status;
  const settlementEvidence = transitionedToPaid
    ? {
        fullyPaidOrderIds: [target.orderId],
        paidItems: await readSettledPaidItems(tx, target.orderId),
      }
    : {};
  const row = await decideChargeAdjustment(tx, {
    requestId,
    status: "APPROVED",
    reviewerId: actor.id,
    approvalBasis: input.approvalBasis,
    reviewedAt: new Date(),
  });
  await audit(tx, {
    action: "RECORD_UPDATED",
    entityType: CHARGE_ADJUSTMENT_ENTITY_TYPE,
    entityKey: { id: requestId },
    employeeId: actor.id,
    details: {
      source: sourceKind(target),
      eventSurchargeId: target.eventSurchargeId,
      roomRentalId: target.roomRentalId,
      orderId: target.orderId,
      reductionAmount: request.reductionAmount,
      reason: row.reason,
      approvalBasis: input.approvalBasis,
      before: {
        status: request.status,
        sourceAmount: target.amount,
        orderStatus: recalculated.status,
      },
      after: {
        status: "APPROVED",
        sourceAmount: adjustedAmount,
        orderStatus,
        orderTotalAmount: recalculated.totalAmount,
        orderDueAmount: recalculated.dueAmount,
      },
      ...settlementEvidence,
    },
  });
  return presentChargeAdjustment(row, collectedAmount);
}

async function rejectAdjustmentRequest(
  tx: Transaction,
  token: string,
  requestId: number,
  input: ChargeAdjustmentDecisionInput,
): Promise<ChargeAdjustmentOutput> {
  const actor = await authorize(tx, token, CHARGE_ADJUSTMENTS_DECIDE_PERMISSION);
  const request = await lockChargeAdjustment(tx, requestId);
  if (request === null) {
    throw new ApiError(404, CHARGE_ADJUSTMENT_ERROR_CODES.NOT_FOUND);
  }
  if (request.status !== "PENDING_APPROVAL") {
    throw new ApiError(
      409,
      CHARGE_ADJUSTMENT_ERROR_CODES.NOT_PENDING,
      "This adjustment request already has a final decision.",
    );
  }
  const row = await decideChargeAdjustment(tx, {
    requestId,
    status: "REJECTED",
    reviewerId: actor.id,
    approvalBasis: input.approvalBasis,
    reviewedAt: new Date(),
  });
  await audit(tx, {
    action: "RECORD_UPDATED",
    entityType: CHARGE_ADJUSTMENT_ENTITY_TYPE,
    entityKey: { id: requestId },
    employeeId: actor.id,
    details: {
      source: sourceKind(request),
      eventSurchargeId: request.eventSurchargeId,
      roomRentalId: request.roomRentalId,
      reductionAmount: request.reductionAmount,
      reason: row.reason,
      approvalBasis: input.approvalBasis,
      before: { status: request.status },
      after: { status: "REJECTED" },
    },
  });
  return presentRow(tx, row);
}

/**
 * Approve one pending adjustment: re-verify that the reduction still fits
 * below the confirmed collections, rewrite the source amount, recalculate the
 * order total, settle the order when nothing remains due, and record the
 * decision. Requires `refunds.approve`; decisions are final.
 */
export function approveChargeAdjustment(
  token: string,
  requestId: number,
  input: ChargeAdjustmentDecisionInput,
): Promise<ChargeAdjustmentOutput> {
  return transaction((tx) =>
    approveAdjustmentRequest(tx, token, requestId, input),
  );
}

/**
 * Reject one pending adjustment with a recorded basis. The source amount stays
 * unchanged and the rejection releases the reserved reduction. Requires
 * `refunds.approve`; decisions are final.
 */
export function rejectChargeAdjustment(
  token: string,
  requestId: number,
  input: ChargeAdjustmentDecisionInput,
): Promise<ChargeAdjustmentOutput> {
  return transaction((tx) =>
    rejectAdjustmentRequest(tx, token, requestId, input),
  );
}

/** One RepeatableRead snapshot of adjustment requests, newest first. */
export function listChargeAdjustments(
  token: string,
  query: ChargeAdjustmentListQuery,
): Promise<ChargeAdjustmentListOutput> {
  return transaction(async (tx) => {
    await authorize(tx, token, CHARGE_ADJUSTMENTS_READ_PERMISSIONS);
    const { rows, count } = await findChargeAdjustmentPage(tx, query);
    const collected = await readCollectedAmounts(tx, rows);
    const items = rows.map((row) =>
      presentChargeAdjustment(row, collectedFor(collected, row)),
    );
    return pageResult(items, query, count);
  }, "RepeatableRead");
}

/** One adjustment request with its target source and recorded decision. */
export function readChargeAdjustment(
  token: string,
  requestId: number,
): Promise<ChargeAdjustmentOutput> {
  return transaction(async (tx) => {
    await authorize(tx, token, CHARGE_ADJUSTMENTS_READ_PERMISSIONS);
    const row = await findChargeAdjustment(tx, requestId);
    if (row === null) {
      throw new ApiError(404, CHARGE_ADJUSTMENT_ERROR_CODES.NOT_FOUND);
    }
    return presentRow(tx, row);
  }, "RepeatableRead");
}
