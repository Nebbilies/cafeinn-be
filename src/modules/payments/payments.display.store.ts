import { randomBytes, randomUUID } from "node:crypto";
import { DISPLAY_SESSION_TOKEN_BYTES } from "./payments.constants.ts";
import type {
  DisplaySessionRecord,
  DisplaySessionStore,
} from "./payments.display.types.ts";

function cloneRecord(record: DisplaySessionRecord): DisplaySessionRecord {
  return { ...record };
}

/**
 * Create an in-memory customer display session store. Tokens index directly to
 * their session record so a rotated token stops resolving immediately, while
 * closed records and expired records stay readable until explicitly swept so
 * callers can distinguish `DISPLAY_SESSION_CLOSED` and `DISPLAY_SESSION_EXPIRED`
 * from an unknown session.
 */
export function createInMemoryDisplaySessionStore(): DisplaySessionStore {
  const sessionsById = new Map<string, DisplaySessionRecord>();
  const sessionIdByToken = new Map<string, string>();

  return {
    create(record) {
      if (sessionsById.has(record.sessionId)) {
        throw new Error(`Display session ${record.sessionId} already exists.`);
      }
      if (sessionIdByToken.has(record.token)) {
        throw new Error("Display session token collides with an existing session.");
      }
      const stored = cloneRecord(record);
      sessionsById.set(stored.sessionId, stored);
      sessionIdByToken.set(stored.token, stored.sessionId);
      return cloneRecord(stored);
    },

    findById(sessionId) {
      const record = sessionsById.get(sessionId);
      return record === undefined ? null : cloneRecord(record);
    },

    findByToken(token) {
      const sessionId = sessionIdByToken.get(token);
      if (sessionId === undefined) return null;
      const record = sessionsById.get(sessionId);
      return record === undefined ? null : cloneRecord(record);
    },

    update(sessionId, patch) {
      const record = sessionsById.get(sessionId);
      if (record === undefined) return null;
      const orderChanged =
        patch.orderId !== undefined && patch.orderId !== record.orderId;
      const methodChanged =
        patch.method !== undefined && patch.method !== record.method;
      if (patch.orderId !== undefined) record.orderId = patch.orderId;
      if (patch.method !== undefined) record.method = patch.method;
      if (orderChanged || methodChanged) record.qrValidAfter = patch.updatedAt;
      record.updatedAt = patch.updatedAt;
      return cloneRecord(record);
    },

    rotateToken(sessionId, nextToken, nextExpiresAt, updatedAt) {
      const record = sessionsById.get(sessionId);
      if (record === undefined) return null;
      const tokenOwner = sessionIdByToken.get(nextToken);
      if (tokenOwner !== undefined && tokenOwner !== sessionId) {
        throw new Error("Display session token collides with an existing session.");
      }
      sessionIdByToken.delete(record.token);
      record.token = nextToken;
      record.expiresAt = nextExpiresAt;
      record.updatedAt = updatedAt;
      sessionIdByToken.set(nextToken, sessionId);
      return cloneRecord(record);
    },

    close(sessionId, closedAt) {
      const record = sessionsById.get(sessionId);
      if (record === undefined) return null;
      record.status = "CLOSED";
      record.closedAt = closedAt;
      record.updatedAt = closedAt;
      return cloneRecord(record);
    },

    sweepExpired(now) {
      let removed = 0;
      for (const [sessionId, record] of sessionsById) {
        if (record.expiresAt.getTime() > now.getTime()) continue;
        sessionsById.delete(sessionId);
        if (sessionIdByToken.get(record.token) === sessionId) {
          sessionIdByToken.delete(record.token);
        }
        removed += 1;
      }
      return removed;
    },
  };
}

export function generateDisplaySessionId(): string {
  return randomUUID().toLowerCase();
}

export function generateDisplaySessionToken(): string {
  return randomBytes(DISPLAY_SESSION_TOKEN_BYTES).toString("hex");
}

export const defaultDisplaySessionStore = createInMemoryDisplaySessionStore();
