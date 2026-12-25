import { createHash } from "node:crypto";

/** Return the lowercase SHA-256 hex digest of a JSON-serialized payload. */
export function hashFingerprint(payload: unknown): string {
  return createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}
