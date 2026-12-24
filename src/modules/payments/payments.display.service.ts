import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { formatOrderCode } from "../../common/utils/order-code.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import type { PaymentMethod } from "../../generated/prisma/enums.ts";
import { authorize } from "../auth/auth.service.ts";
import { buildDisplaySessionCreatedAudit } from "./payments.audit.ts";
import {
  DEFAULT_DISPLAY_SESSION_TTL_SECONDS,
  PAYMENT_ERROR_CODES,
  PAYMENTS_MANAGE_PERMISSION,
} from "./payments.constants.ts";
import {
  findOrderDisplaySnapshot,
  type OrderDisplayQrIntentRow,
  type OrderDisplayRow,
  type OrderDisplaySnapshot,
} from "./payments.display.repository.ts";
import {
  defaultDisplaySessionStore,
  generateDisplaySessionId,
  generateDisplaySessionToken,
} from "./payments.display.store.ts";
import type {
  CreateDisplaySessionInput,
  DisplayPaymentStatus,
  DisplayProjectionDto,
  DisplayQrDto,
  DisplayRoomChargeLineDto,
  DisplaySessionOutputDto,
  DisplaySessionRecord,
  DisplaySessionServiceDeps,
  DisplaySessionStateDto,
  DisplaySessionStore,
  DisplaySurchargeLineDto,
  UpdateDisplaySessionInput,
} from "./payments.display.types.ts";
import { buildActiveOrderItemLines } from "./payments.lines.ts";
import { displayToken as displayTokenSchema } from "./payments.schema.ts";

const EXPIRED_SESSION_RETENTION_MS = 60 * 60 * 1000;

type ResolvedDisplayDeps = {
  store: DisplaySessionStore;
  now: () => Date;
  ttlSeconds: number;
  generateToken: () => string;
  generateSessionId: () => string;
};

type PaymentStatusInput = {
  orderStatus: OrderDisplayRow["status"];
  hasReconciliation: boolean;
  method: PaymentMethod;
  hasActiveQrIntent: boolean;
  collectedAmount: number;
  remainingAmount: number;
};

function currentTime(): Date {
  return new Date();
}

function resolveDisplayDeps(
  deps?: DisplaySessionServiceDeps,
): ResolvedDisplayDeps {
  return {
    store: deps?.store ?? defaultDisplaySessionStore,
    now: deps?.now ?? currentTime,
    ttlSeconds: deps?.ttlSeconds ?? DEFAULT_DISPLAY_SESSION_TTL_SECONDS,
    generateToken: deps?.generateToken ?? generateDisplaySessionToken,
    generateSessionId: deps?.generateSessionId ?? generateDisplaySessionId,
  };
}

function expiresAfter(now: Date, ttlSeconds: number): Date {
  return new Date(now.getTime() + ttlSeconds * 1000);
}

function assertSessionUsable(
  record: DisplaySessionRecord | null,
  now: Date,
): DisplaySessionRecord {
  if (record === null) {
    throw new ApiError(404, PAYMENT_ERROR_CODES.DISPLAY_SESSION_NOT_FOUND);
  }
  if (record.status === "CLOSED") {
    throw new ApiError(410, PAYMENT_ERROR_CODES.DISPLAY_SESSION_CLOSED);
  }
  if (
    record.status === "EXPIRED" ||
    now.getTime() >= record.expiresAt.getTime()
  ) {
    throw new ApiError(410, PAYMENT_ERROR_CODES.DISPLAY_SESSION_EXPIRED);
  }
  return record;
}

function resolveActiveQrIntent(
  qrIntent: OrderDisplayQrIntentRow | null,
  orderStatus: OrderDisplayRow["status"],
  remainingAmount: number,
  now: Date,
  qrValidAfter: Date | null,
): OrderDisplayQrIntentRow | null {
  if (qrIntent === null) return null;
  if (qrIntent.expiresAt.getTime() <= now.getTime()) return null;
  if (qrIntent.amount !== remainingAmount) return null;
  if (remainingAmount <= 0) return null;
  if (orderStatus !== "OPEN") return null;
  if (
    qrValidAfter !== null &&
    qrIntent.createdAt.getTime() < qrValidAfter.getTime()
  ) {
    return null;
  }
  return qrIntent;
}

function buildDisplayQr(
  paymentStatus: DisplayPaymentStatus,
  activeQrIntent: OrderDisplayQrIntentRow | null,
): DisplayQrDto | null {
  if (paymentStatus !== "AWAITING_TRANSFER" || activeQrIntent === null) return null;
  return {
    transactionId: activeQrIntent.transactionId,
    amount: activeQrIntent.amount,
    transferContent: activeQrIntent.transferContent,
    qrPayload: activeQrIntent.qrPayload,
    expiresAt: activeQrIntent.expiresAt.toISOString(),
  };
}

function resolvePaymentStatus(input: PaymentStatusInput): DisplayPaymentStatus {
  if (input.orderStatus === "CANCELLED") return "CANCELLED";
  if (input.orderStatus === "PAID") return "PAID";
  if (input.hasReconciliation) return "RECONCILIATION_REQUIRED";
  if (input.method === "BANK_TRANSFER" && input.hasActiveQrIntent) {
    return "AWAITING_TRANSFER";
  }
  if (input.collectedAmount > 0 && input.remainingAmount > 0) {
    return "PARTIALLY_PAID";
  }
  return "WAITING_PAYMENT";
}

function buildDisplaySurcharges(
  order: OrderDisplayRow,
): DisplaySurchargeLineDto[] {
  return order.eventSurcharges.map((surcharge) => ({
    eventSurchargeId: surcharge.id,
    unitPrice: surcharge.unitPrice,
    amount: surcharge.amount,
  }));
}

function buildDisplayRoomCharges(
  order: OrderDisplayRow,
): DisplayRoomChargeLineDto[] {
  return order.roomRentals.map((rental) => ({
    roomRentalId: rental.id,
    roomCode: rental.room.code,
    roomName: rental.room.name,
    checkedInAt: rental.checkedInAt.toISOString(),
    checkedOutAt: rental.checkedOutAt?.toISOString() ?? null,
    amount: rental.amount ?? 0,
  }));
}

function buildProjection(
  snapshot: OrderDisplaySnapshot,
  method: PaymentMethod,
  now: Date,
  qrValidAfter: Date | null,
): DisplayProjectionDto {
  const { order, collectedAmount, hasReconciliation, qrIntent } = snapshot;
  const items = buildActiveOrderItemLines(order.orderItems);
  const surcharges = buildDisplaySurcharges(order);
  const roomCharges = buildDisplayRoomCharges(order);
  const itemsAmount = items.reduce((sum, line) => sum + line.lineTotal, 0);
  const surchargeAmount = surcharges.reduce(
    (sum, line) => sum + line.amount,
    0,
  );
  const roomChargeAmount = roomCharges.reduce(
    (sum, line) => sum + line.amount,
    0,
  );
  const totalAmount = itemsAmount + surchargeAmount + roomChargeAmount;
  const remainingAmount = Math.max(0, totalAmount - collectedAmount);
  const activeQrIntent = resolveActiveQrIntent(
    qrIntent,
    order.status,
    remainingAmount,
    now,
    qrValidAfter,
  );
  const paymentStatus = resolvePaymentStatus({
    orderStatus: order.status,
    hasReconciliation,
    method,
    hasActiveQrIntent: activeQrIntent !== null,
    collectedAmount,
    remainingAmount,
  });
  return {
    orderId: order.id,
    orderCode: formatOrderCode(order.id),
    serviceType: order.serviceType,
    method,
    paymentStatus,
    currency: "VND",
    items,
    surcharges,
    roomCharges,
    itemsAmount,
    surchargeAmount,
    roomChargeAmount,
    totalAmount,
    collectedAmount,
    remainingAmount,
    qr: buildDisplayQr(paymentStatus, activeQrIntent),
    updatedAt: now.toISOString(),
  };
}

function presentSessionState(
  record: DisplaySessionRecord,
): DisplaySessionStateDto {
  return {
    sessionId: record.sessionId,
    token: record.token,
    orderId: record.orderId,
    method: record.method,
    status: record.status,
    createdByEmployeeId: record.createdByEmployeeId,
    createdAt: record.createdAt.toISOString(),
    updatedAt: record.updatedAt.toISOString(),
    expiresAt: record.expiresAt.toISOString(),
    closedAt: record.closedAt?.toISOString() ?? null,
  };
}

function presentSessionOutput(
  record: DisplaySessionRecord,
  projection: DisplayProjectionDto,
): DisplaySessionOutputDto {
  return { ...presentSessionState(record), projection };
}

async function loadDisplaySnapshot(
  tx: Transaction,
  orderId: number,
  now: Date,
): Promise<OrderDisplaySnapshot> {
  const snapshot = await findOrderDisplaySnapshot(tx, orderId, now);
  if (snapshot === null) throw new ApiError(404, "ORDER_NOT_FOUND");
  return snapshot;
}

/**
 * Open a customer display session for one order and payment method, audit the
 * created session without exposing its raw token, and return the live guest
 * projection from the same order snapshot.
 */
export async function createDisplaySession(
  token: string,
  input: CreateDisplaySessionInput,
  deps?: DisplaySessionServiceDeps,
): Promise<DisplaySessionOutputDto> {
  const resolved = resolveDisplayDeps(deps);
  const { record, projection, now } = await transaction(async (tx) => {
    const actor = await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
    const now = resolved.now();
    const snapshot = await loadDisplaySnapshot(tx, input.orderId, now);
    const sessionId = resolved.generateSessionId();
    const sessionToken = resolved.generateToken();
    if (resolved.store.findById(sessionId) !== null) {
      throw new Error(`Display session ${sessionId} already exists.`);
    }
    if (resolved.store.findByToken(sessionToken) !== null) {
      throw new Error("Display session token collides with an existing session.");
    }
    const expiresAt = expiresAfter(now, resolved.ttlSeconds);
    const record: DisplaySessionRecord = {
      sessionId,
      token: sessionToken,
      orderId: input.orderId,
      method: input.method,
      status: "ACTIVE",
      createdByEmployeeId: actor.id,
      createdAt: now,
      updatedAt: now,
      expiresAt,
      closedAt: null,
      qrValidAfter: null,
    };
    await audit(
      tx,
      buildDisplaySessionCreatedAudit({
        sessionId,
        orderId: input.orderId,
        method: input.method,
        employeeId: actor.id,
        expiresAt,
      }),
    );
    return {
      record,
      projection: buildProjection(
        snapshot,
        input.method,
        now,
        record.qrValidAfter,
      ),
      now,
    };
  }, "RepeatableRead");
  resolved.store.sweepExpired(
    new Date(now.getTime() - EXPIRED_SESSION_RETENTION_MS),
  );
  resolved.store.create(record);
  return presentSessionOutput(record, projection);
}

const MAX_DISPLAY_SESSION_RETRIES = 3;

async function updateDisplaySessionAttempt(
  token: string,
  sessionId: string,
  input: UpdateDisplaySessionInput,
  resolved: ResolvedDisplayDeps,
  attempt: number,
): Promise<DisplaySessionOutputDto> {
  const { nextOrderId, snapshot } = await transaction(async (tx) => {
    await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
    const now = resolved.now();
    const session = assertSessionUsable(resolved.store.findById(sessionId), now);
    const nextOrderId = input.orderId ?? session.orderId;
    const snapshot = await loadDisplaySnapshot(tx, nextOrderId, now);
    return { nextOrderId, snapshot };
  }, "RepeatableRead");
  const postNow = resolved.now();
  const current = assertSessionUsable(
    resolved.store.findById(sessionId),
    postNow,
  );
  if ((input.orderId ?? current.orderId) !== nextOrderId) {
    if (attempt + 1 >= MAX_DISPLAY_SESSION_RETRIES) {
      throw new ApiError(
        409,
        "CONFLICT",
        "Display session changed concurrently; retry the request.",
      );
    }
    return updateDisplaySessionAttempt(
      token,
      sessionId,
      input,
      resolved,
      attempt + 1,
    );
  }
  const updated = resolved.store.update(sessionId, {
    orderId: input.orderId,
    method: input.method,
    updatedAt: postNow,
  });
  if (updated === null) {
    throw new ApiError(404, PAYMENT_ERROR_CODES.DISPLAY_SESSION_NOT_FOUND);
  }
  return presentSessionOutput(
    updated,
    buildProjection(snapshot, updated.method, postNow, updated.qrValidAfter),
  );
}

/**
 * Change a display session's order, method, or both while active and recompute
 * the guest projection from the new order snapshot.
 */
export function updateDisplaySession(
  token: string,
  sessionId: string,
  input: UpdateDisplaySessionInput,
  deps?: DisplaySessionServiceDeps,
): Promise<DisplaySessionOutputDto> {
  return updateDisplaySessionAttempt(
    token,
    sessionId,
    input,
    resolveDisplayDeps(deps),
    0,
  );
}

async function rotateDisplaySessionAttempt(
  token: string,
  sessionId: string,
  resolved: ResolvedDisplayDeps,
  attempt: number,
): Promise<DisplaySessionOutputDto> {
  const { snapshotOrderId, snapshot } = await transaction(async (tx) => {
    await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
    const now = resolved.now();
    const session = assertSessionUsable(resolved.store.findById(sessionId), now);
    const snapshot = await loadDisplaySnapshot(tx, session.orderId, now);
    return { snapshotOrderId: session.orderId, snapshot };
  }, "RepeatableRead");
  const postNow = resolved.now();
  const current = assertSessionUsable(
    resolved.store.findById(sessionId),
    postNow,
  );
  if (current.orderId !== snapshotOrderId) {
    if (attempt + 1 >= MAX_DISPLAY_SESSION_RETRIES) {
      throw new ApiError(
        409,
        "CONFLICT",
        "Display session changed concurrently; retry the request.",
      );
    }
    return rotateDisplaySessionAttempt(token, sessionId, resolved, attempt + 1);
  }
  const nextToken = resolved.generateToken();
  const nextExpiresAt = expiresAfter(postNow, resolved.ttlSeconds);
  const updated = resolved.store.rotateToken(
    sessionId,
    nextToken,
    nextExpiresAt,
    postNow,
  );
  if (updated === null) {
    throw new ApiError(404, PAYMENT_ERROR_CODES.DISPLAY_SESSION_NOT_FOUND);
  }
  return presentSessionOutput(
    updated,
    buildProjection(snapshot, updated.method, postNow, updated.qrValidAfter),
  );
}

/**
 * Replace the display token immediately and extend the session lifetime.
 * The previous token stops resolving at once; closed and expired sessions are
 * rejected with their dedicated lifecycle errors.
 */
export function rotateDisplaySessionToken(
  token: string,
  sessionId: string,
  deps?: DisplaySessionServiceDeps,
): Promise<DisplaySessionOutputDto> {
  return rotateDisplaySessionAttempt(
    token,
    sessionId,
    resolveDisplayDeps(deps),
    0,
  );
}

/**
 * Close an active display session and retain its closed record so paired guest
 * screens receive `410 DISPLAY_SESSION_CLOSED` instead of an unknown token.
 */
export async function closeDisplaySession(
  token: string,
  sessionId: string,
  deps?: DisplaySessionServiceDeps,
): Promise<DisplaySessionStateDto> {
  const resolved = resolveDisplayDeps(deps);
  await transaction(async (tx) => {
    await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
  });
  const now = resolved.now();
  assertSessionUsable(resolved.store.findById(sessionId), now);
  const closed = resolved.store.close(sessionId, now);
  if (closed === null) {
    throw new ApiError(404, PAYMENT_ERROR_CODES.DISPLAY_SESSION_NOT_FOUND);
  }
  return presentSessionState(closed);
}

/**
 * Read the guest-facing projection for one paired display token. The token is
 * validated, resolved to an active session, and the order ledger is read from a
 * single repeatable-read snapshot.
 */
export function readGuestDisplayProjection(
  displayToken: string,
  deps?: DisplaySessionServiceDeps,
): Promise<DisplayProjectionDto> {
  const parsedToken = displayTokenSchema.safeParse(displayToken);
  if (!parsedToken.success) {
    return Promise.reject(
      new ApiError(400, "INVALID_INPUT", "Invalid display token."),
    );
  }
  const resolved = resolveDisplayDeps(deps);
  return transaction(async (tx) => {
    const now = resolved.now();
    const session = assertSessionUsable(
      resolved.store.findByToken(parsedToken.data),
      now,
    );
    const snapshot = await loadDisplaySnapshot(tx, session.orderId, now);
    return buildProjection(snapshot, session.method, now, session.qrValidAfter);
  }, "RepeatableRead");
}
