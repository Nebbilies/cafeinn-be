import { createHash, createHmac, timingSafeEqual } from "node:crypto";
import { z } from "zod";
import { ApiError } from "../../common/api-error.ts";
import {
  MAX_SIGNED_INT,
  MAX_UNSIGNED_INT,
} from "../../common/constants/database-limits.constants.ts";
import { ORDER_CODE_PREFIX } from "../../common/constants/order-code.constants.ts";
import { formatOrderCode } from "../../common/utils/order-code.ts";
import { MIN_PAYMENT_WEBHOOK_SECRET_LENGTH } from "../../config/env.ts";
import {
  MAX_BANK_REFERENCE_LENGTH,
  MAX_RECONCILIATION_NOTE_LENGTH,
  MAX_TRANSFER_CONTENT_LENGTH,
} from "./payments.constants.ts";
import type { PaymentSourcesDto } from "./payments.schema.ts";

const SIGNATURE_PATTERN = /^sha256=([0-9a-fA-F]{64})$/;
const TIMESTAMP_PATTERN = /^(?:0|[1-9]\d*)$/;
const INTENT_CODE_PATTERN = new RegExp(
  String.raw`(?:^|[^A-Za-z0-9])${ORDER_CODE_PREFIX}[-_\s]*0*(\d{1,10})[-_\s]*T0*(\d{1,10})(?=$|[^A-Za-z0-9])`,
  "gi",
);
const ORDER_CODE_PATTERN = new RegExp(
  String.raw`(?:^|[^A-Za-z0-9])${ORDER_CODE_PREFIX}[-_\s]*0*(\d{1,10})(?=$|[^A-Za-z0-9])`,
  "gi",
);

/**
 * Format an intent-bound bank transfer memo carrying both the order code and
 * the payment transaction ID (for example `DH042T91`).
 */
export function formatQrIntentTransferContent(
  orderId: number,
  intentId: number,
): string {
  return `${formatOrderCode(orderId)}T${intentId}`;
}

const INCOMING_TRANSFER_TYPE = "in";

/** Fields every SePay webhook carries; outgoing transfers need nothing more. */
const sePayWebhookEnvelopeSchema = z.object({
  transferType: z.string().min(1),
});

export const sePayWebhookPayloadSchema = sePayWebhookEnvelopeSchema.extend({
  id: z.union([z.number().int().finite(), z.string().min(1)]),
  referenceCode: z.string().trim().min(1).max(MAX_BANK_REFERENCE_LENGTH),
  transferAmount: z.int().positive().max(MAX_UNSIGNED_INT),
  code: z.string().nullable().optional(),
  content: z
    .string()
    .nullable()
    .optional()
    .transform((value) => value ?? ""),
});

export type SePayWebhookPayload = z.infer<typeof sePayWebhookPayloadSchema>;

/** OpenAPI request schema separating incoming transfers from ignored outgoing envelopes. */
export const sePayWebhookRequestSchema = z.union([
  sePayWebhookPayloadSchema.extend({ transferType: z.literal("in") }),
  z.object({
    transferType: z.literal("out"),
    id: z.union([z.number().int().finite(), z.string()]).optional(),
    referenceCode: z.string().optional(),
    transferAmount: z.number().int().nonnegative().optional(),
    code: z.string().nullable().optional(),
    content: z.string().nullable().optional(),
  }),
]);

export type WebhookVerificationInput = {
  rawBody: Buffer | undefined;
  signatureHeader: string | string[] | undefined;
  timestampHeader: string | string[] | undefined;
  secret: string | undefined;
  maxDriftSeconds: number;
  nowMs?: number;
};

export type WebhookAllocationDraft = {
  amount: number;
  orderId: number | null;
  eventSurchargeId: number | null;
  roomRentalId: number | null;
};

function singleHeaderValue(
  header: string | string[] | undefined,
): string | null {
  return typeof header === "string" ? header.trim() : null;
}

function webhookAuthError(): ApiError {
  return new ApiError(
    401,
    "WEBHOOK_AUTH_FAILED",
    "Webhook authentication failed.",
  );
}

/**
 * Compute the lowercase SHA-256 hex digest of the exact raw webhook wire bytes.
 */
export function hashWebhookPayload(rawBody: Buffer): string {
  return createHash("sha256").update(rawBody).digest("hex");
}

/**
 * Verify SePay HMAC-SHA256 authentication over `<timestamp>.<raw_body>` with a
 * constant-time digest comparison and timestamp drift window check. Returns the
 * raw-body SHA-256 hash on success and throws `401 WEBHOOK_AUTH_FAILED` on any
 * missing secret, malformed header, stale timestamp, or signature mismatch.
 */
export function verifySePayWebhookSignature(
  input: WebhookVerificationInput,
): { timestamp: number; payloadHash: string } {
  const { secret, rawBody, maxDriftSeconds } = input;
  if (secret === undefined || secret.length < MIN_PAYMENT_WEBHOOK_SECRET_LENGTH) {
    throw webhookAuthError();
  }
  const signatureValue = singleHeaderValue(input.signatureHeader);
  const timestampValue = singleHeaderValue(input.timestampHeader);
  if (
    signatureValue === null ||
    timestampValue === null ||
    !Buffer.isBuffer(rawBody)
  ) {
    throw webhookAuthError();
  }
  const signatureMatch = SIGNATURE_PATTERN.exec(signatureValue);
  if (signatureMatch === null || !TIMESTAMP_PATTERN.test(timestampValue)) {
    throw webhookAuthError();
  }
  const timestamp = Number(timestampValue);
  if (!Number.isSafeInteger(timestamp)) {
    throw webhookAuthError();
  }
  const nowSec = Math.floor((input.nowMs ?? Date.now()) / 1000);
  if (Math.abs(nowSec - timestamp) > maxDriftSeconds) {
    throw webhookAuthError();
  }
  const signedPayload = Buffer.concat([
    Buffer.from(`${timestampValue}.`, "utf8"),
    rawBody,
  ]);
  const expected = createHmac("sha256", secret).update(signedPayload).digest();
  const provided = Buffer.from(signatureMatch[1], "hex");
  if (provided.length !== expected.length || !timingSafeEqual(expected, provided)) {
    throw webhookAuthError();
  }
  return { timestamp, payloadHash: hashWebhookPayload(rawBody) };
}

/**
 * Parse an already-authenticated SePay webhook body from its exact raw wire
 * bytes. Reads the `transferType` envelope first and returns `null` for any
 * transfer that is not incoming, before incoming-only fields (`referenceCode`,
 * `transferAmount`) are validated. Incoming transfers return the fully
 * validated payload.
 */
export function parseIncomingSePayWebhook(
  rawBody: Buffer,
): SePayWebhookPayload | null {
  let decoded: unknown;
  try {
    decoded = JSON.parse(rawBody.toString("utf8"));
  } catch {
    throw new ApiError(
      400,
      "INVALID_INPUT",
      "Send a valid JSON request body.",
    );
  }
  const envelope = sePayWebhookEnvelopeSchema.parse(decoded);
  if (envelope.transferType !== INCOMING_TRANSFER_TYPE) return null;
  return sePayWebhookPayloadSchema.parse(decoded);
}

export type ExtractedWebhookReference = {
  orderId: number | null;
  intentId: number | null;
};

function isPositiveSafeDbId(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 1 && value <= MAX_SIGNED_INT;
}

function extractUniqueIntentReference(text: string): {
  reference: { orderId: number; intentId: number } | null;
  ambiguous: boolean;
} {
  INTENT_CODE_PATTERN.lastIndex = 0;
  const matched = new Map<string, { orderId: number; intentId: number }>();
  let match = INTENT_CODE_PATTERN.exec(text);
  while (match !== null) {
    const orderId = Number(match[1]);
    const intentId = Number(match[2]);
    if (isPositiveSafeDbId(orderId) && isPositiveSafeDbId(intentId)) {
      matched.set(`${orderId}:${intentId}`, { orderId, intentId });
    }
    match = INTENT_CODE_PATTERN.exec(text);
  }
  if (matched.size === 1) {
    const [only] = matched.values();
    return { reference: only, ambiguous: false };
  }
  return { reference: null, ambiguous: matched.size > 1 };
}

function extractUniqueOrderId(text: string): {
  orderId: number | null;
  ambiguous: boolean;
} {
  ORDER_CODE_PATTERN.lastIndex = 0;
  const matched = new Set<number>();
  let match = ORDER_CODE_PATTERN.exec(text);
  while (match !== null) {
    const parsed = Number(match[1]);
    if (isPositiveSafeDbId(parsed)) {
      matched.add(parsed);
    }
    match = ORDER_CODE_PATTERN.exec(text);
  }
  if (matched.size === 1) {
    const [only] = matched;
    return { orderId: only, ambiguous: false };
  }
  return { orderId: null, ambiguous: matched.size > 1 };
}

function matchFirstText<T>(
  texts: readonly string[],
  extract: (text: string) => { value: T | null; ambiguous: boolean },
): { value: T | null; ambiguous: boolean } {
  for (const text of texts) {
    const result = extract(text);
    if (result.value !== null || result.ambiguous) return result;
  }
  return { value: null, ambiguous: false };
}

/**
 * Extract the target CafeInn order ID and optional payment intent ID from
 * SePay's nullable `code` field and transfer memo `content`. Recognizes
 * intent-bound tokens (`DH042T91`) first, then plain order codes (`DH042`).
 * Returns nulls when absent or ambiguous.
 */
export function extractPaymentReferenceFromWebhook(input: {
  code?: string | null;
  content: string;
}): ExtractedWebhookReference {
  const texts = [input.code?.trim() ?? "", input.content.trim()].filter(
    (text) => text.length > 0,
  );
  const bound = matchFirstText(texts, (text) => {
    const result = extractUniqueIntentReference(text);
    return { value: result.reference, ambiguous: result.ambiguous };
  });
  if (bound.value !== null) return bound.value;
  if (bound.ambiguous) return { orderId: null, intentId: null };
  const order = matchFirstText(texts, (text) => {
    const result = extractUniqueOrderId(text);
    return { value: result.orderId, ambiguous: result.ambiguous };
  });
  return { orderId: order.value, intentId: null };
}

/**
 * Extract the target CafeInn order ID from SePay's nullable `code` field and
 * transfer memo `content`, handling case differences, bank-stripped hyphens,
 * intent-bound tokens, and surrounding memo text. Returns `null` when absent or
 * ambiguous.
 */
export function extractOrderIdFromWebhook(input: {
  code?: string | null;
  content: string;
}): number | null {
  return extractPaymentReferenceFromWebhook(input).orderId;
}

/** Normalize raw memo text for storage in `payment_transactions.transfer_content`. */
export function normalizeWebhookTransferContent(input: {
  code?: string | null;
  content: string;
}): string | null {
  const content = input.content.trim();
  if (content.length > 0) return content.slice(0, MAX_TRANSFER_CONTENT_LENGTH);
  const code = input.code?.trim() ?? "";
  if (code.length > 0) return code.slice(0, MAX_TRANSFER_CONTENT_LENGTH);
  return null;
}

/** Truncate a reconciliation note to the column width. */
export function truncateReconciliationNote(note: string): string {
  return note.slice(0, MAX_RECONCILIATION_NOTE_LENGTH);
}

function appendSourceAllocation(
  allocations: WebhookAllocationDraft[],
  remaining: number,
  due: number,
  target: Omit<WebhookAllocationDraft, "amount">,
): number {
  if (remaining <= 0 || due <= 0) return remaining;
  const allocated = Math.min(remaining, due);
  allocations.push({ amount: allocated, ...target });
  return remaining - allocated;
}

/**
 * Allocate an exact bank-transfer amount across an order's remaining unpaid
 * sources (items, attached event surcharges, attached room rentals) without
 * exceeding any source's remaining due.
 */
export function buildWebhookAllocations(
  orderId: number,
  amount: number,
  summary: PaymentSourcesDto,
): WebhookAllocationDraft[] {
  const allocations: WebhookAllocationDraft[] = [];
  let remaining = appendSourceAllocation(
    allocations,
    amount,
    summary.sources.items.dueAmount,
    { orderId, eventSurchargeId: null, roomRentalId: null },
  );
  for (const surcharge of summary.sources.eventSurcharges) {
    remaining = appendSourceAllocation(
      allocations,
      remaining,
      surcharge.dueAmount,
      {
        orderId: null,
        eventSurchargeId: surcharge.eventSurchargeId,
        roomRentalId: null,
      },
    );
  }
  for (const rental of summary.sources.roomRentals) {
    remaining = appendSourceAllocation(
      allocations,
      remaining,
      rental.dueAmount,
      {
        orderId: null,
        eventSurchargeId: null,
        roomRentalId: rental.roomRentalId,
      },
    );
  }
  if (remaining !== 0) {
    throw new Error("Transfer amount exceeds order remaining due.");
  }
  return allocations;
}
