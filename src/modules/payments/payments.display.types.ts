import type { PaymentMethod } from "../../generated/prisma/enums.ts";
import type { DisplaySessionStatus } from "./payments.schema.ts";

export type {
  CreateDisplaySessionInput,
  DisplayOrderLineDto,
  DisplayPaymentStatus,
  DisplayProjectionDto,
  DisplayQrDto,
  DisplayRoomChargeLineDto,
  DisplaySessionOutputDto,
  DisplaySessionStateDto,
  DisplaySessionStatus,
  DisplaySurchargeLineDto,
  UpdateDisplaySessionInput,
} from "./payments.schema.ts";

/**
 * Ephemeral server-side record for one paired guest-facing display session.
 * The raw `token` is only exposed to authorized staff session responses and
 * must never be written to audit logs or echoed back in guest projections.
 */
export type DisplaySessionRecord = {
  sessionId: string;
  token: string;
  orderId: number;
  method: PaymentMethod;
  status: DisplaySessionStatus;
  createdByEmployeeId: number;
  createdAt: Date;
  updatedAt: Date;
  expiresAt: Date;
  closedAt: Date | null;
  qrValidAfter: Date | null;
};

export type DisplaySessionUpdatePatch = {
  orderId?: number;
  method?: PaymentMethod;
  updatedAt: Date;
};

/**
 * Swappable storage seam for ephemeral display sessions.
 * Implementations must keep tokens unique across active records, preserve
 * `CLOSED` records until `expiresAt` so guest reads return `410`, and stop
 * resolving a previous token immediately after `rotateToken`.
 */
export interface DisplaySessionStore {
  create(record: DisplaySessionRecord): DisplaySessionRecord;
  findById(sessionId: string): DisplaySessionRecord | null;
  findByToken(token: string): DisplaySessionRecord | null;
  update(
    sessionId: string,
    patch: DisplaySessionUpdatePatch,
  ): DisplaySessionRecord | null;
  rotateToken(
    sessionId: string,
    nextToken: string,
    nextExpiresAt: Date,
    updatedAt: Date,
  ): DisplaySessionRecord | null;
  close(sessionId: string, closedAt: Date): DisplaySessionRecord | null;
  sweepExpired(now: Date): number;
}

/** Injectable clock, token, and store overrides for display session logic. */
export type DisplaySessionServiceDeps = {
  store?: DisplaySessionStore;
  now?: () => Date;
  ttlSeconds?: number;
  generateToken?: () => string;
  generateSessionId?: () => string;
};
