import { createHmac } from "node:crypto";

export const TEST_WEBHOOK_SECRET = "sepay-test-webhook-secret-0123456789";

export type SePayTestPayload = {
  id: number | string;
  referenceCode: string;
  transferType: string;
  transferAmount: number;
  code: string | null;
  content: string;
  [key: string]: unknown;
};

export function signSePayPayload(
  rawBody: string | Buffer,
  options: {
    secret?: string;
    timestamp?: number;
    uppercaseHex?: boolean;
  } = {},
) {
  const secret = options.secret ?? TEST_WEBHOOK_SECRET;
  const timestamp = options.timestamp ?? Math.floor(Date.now() / 1000);
  const bodyBuffer = Buffer.isBuffer(rawBody)
    ? rawBody
    : Buffer.from(rawBody, "utf8");
  const signedPayload = Buffer.concat([
    Buffer.from(`${timestamp}.`, "utf8"),
    bodyBuffer,
  ]);
  const digest = createHmac("sha256", secret)
    .update(signedPayload)
    .digest("hex");
  const hex = options.uppercaseHex ? digest.toUpperCase() : digest;
  return {
    rawBody: bodyBuffer,
    timestamp: String(timestamp),
    signature: `sha256=${hex}`,
  };
}

export function postSignedWebhook(
  base: string,
  payload: SePayTestPayload | string,
  options: {
    secret?: string;
    timestamp?: number;
    uppercaseHex?: boolean;
    headers?: Record<string, string | undefined>;
    contentType?: string;
  } = {},
) {
  const rawString =
    typeof payload === "string" ? payload : JSON.stringify(payload);
  const signed = signSePayPayload(rawString, options);
  const headers: Record<string, string> = {
    "content-type": options.contentType ?? "application/json",
    "x-sepay-timestamp": signed.timestamp,
    "x-sepay-signature": signed.signature,
  };
  for (const [key, value] of Object.entries(options.headers ?? {})) {
    if (value === undefined) {
      delete headers[key];
    } else {
      headers[key] = value;
    }
  }
  return fetch(`${base}/api/v1/webhooks/payments`, {
    method: "POST",
    headers,
    body: rawString,
  });
}
