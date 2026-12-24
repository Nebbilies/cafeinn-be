import express, { Router } from "express";
import type { PaymentConfig } from "../../config/env.ts";
import { rateLimit } from "../../common/middleware/rate-limit.ts";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  DISPLAY_CACHE_CONTROL_HEADER,
  DISPLAY_GUEST_RATE_LIMIT_PER_MINUTE,
  PAYMENT_WEBHOOK_BODY_LIMIT,
  PAYMENT_WEBHOOK_SIGNATURE_HEADER,
  PAYMENT_WEBHOOK_TIMESTAMP_HEADER,
} from "./payments.constants.ts";
import {
  createDisplaySessionInput,
  displaySessionId,
  displayToken,
  updateDisplaySessionInput,
  cashCollectionInput,
  paymentOrderId,
  paymentSourcesQuery,
  paymentTransactionId,
  qrIntentInput,
  reconcilePaymentInput,
  reconciliationQuery,
  receiptDeliveryInput,
  recordBankTransferReturnInput,
} from "./payments.schema.ts";
import {
  assertCashTenderSufficient,
  collectCash,
  createQrPaymentIntent,
  readOrderPaymentSources,
} from "./payments.service.ts";
import {
  closeDisplaySession,
  createDisplaySession,
  readGuestDisplayProjection,
  rotateDisplaySessionToken,
  updateDisplaySession,
} from "./payments.display.service.ts";
import type { DisplaySessionServiceDeps } from "./payments.display.types.ts";
import {
  deliverReceipt,
  issueReceipt,
  readReceipt,
  reprintReceipt,
} from "./payments.receipt.service.ts";
import type { ReceiptServiceDeps } from "./payments.receipt.types.ts";
import {
  listReconciliationTransactions,
  reconcilePaymentTransaction,
  recordBankTransferReturn,
} from "./payments.reconciliation.service.ts";
import { ingestPaymentWebhook } from "./payments.webhook.service.ts";

/** Optional service seams injected by `createApp` for display and receipt flows. */
export type PaymentRoutesDeps = {
  display?: DisplaySessionServiceDeps;
  receipt?: ReceiptServiceDeps;
};

const DISPLAY_METHOD_NOT_ALLOWED = {
  error: {
    code: "METHOD_NOT_ALLOWED",
    message:
      "Only GET and HEAD are allowed for guest customer display projections.",
  },
} as const;

export function paymentOrderRoutes(paymentConfig: PaymentConfig) {
  const router = Router();

  router.get("/:orderId/payment-sources", async (req, res) => {
    const token = requireToken(req);
    const orderId = paymentOrderId.parse(req.params.orderId);
    const { transactionId } = paymentSourcesQuery.parse(req.query);
    res.json(
      await readOrderPaymentSources(token, orderId, transactionId),
    );
  });

  router.post("/:orderId/payments/cash", async (req, res) => {
    const token = requireToken(req);
    const orderId = paymentOrderId.parse(req.params.orderId);
    const input = cashCollectionInput.parse(req.body ?? {});
    assertCashTenderSufficient(input);
    const result = await collectCash(token, orderId, input);
    res.status(result.replayed ? 200 : 201).json(result);
  });

  router.post("/:orderId/payments/qr-intents", async (req, res) => {
    const token = requireToken(req);
    const orderId = paymentOrderId.parse(req.params.orderId);
    const input = qrIntentInput.parse(req.body ?? {});
    const result = await createQrPaymentIntent(
      token,
      orderId,
      input,
      paymentConfig,
    );
    res.status(result.replayed ? 200 : 201).json(result.intent);
  });

  return router;
}

/**
 * Staff reconciliation, customer display, and receipt routes. All endpoints
 * require a staff session; `createApp` mounts this router under `/api/v1/payments`
 * inside `trustedWrites` so mutations also enforce trusted origins.
 */
export function paymentRoutes({
  display,
  receipt,
}: PaymentRoutesDeps = {}) {
  const router = Router();

  router.post("/display-sessions", async (req, res) => {
    const token = requireToken(req);
    const input = createDisplaySessionInput.parse(req.body ?? {});
    res.status(201).json(await createDisplaySession(token, input, display));
  });

  router.patch("/display-sessions/:sessionId", async (req, res) => {
    const token = requireToken(req);
    const sessionId = displaySessionId.parse(req.params.sessionId);
    const input = updateDisplaySessionInput.parse(req.body ?? {});
    res.json(await updateDisplaySession(token, sessionId, input, display));
  });

  router.post("/display-sessions/:sessionId/rotate", async (req, res) => {
    const token = requireToken(req);
    const sessionId = displaySessionId.parse(req.params.sessionId);
    res.json(await rotateDisplaySessionToken(token, sessionId, display));
  });

  router.post("/display-sessions/:sessionId/close", async (req, res) => {
    const token = requireToken(req);
    const sessionId = displaySessionId.parse(req.params.sessionId);
    res.json(await closeDisplaySession(token, sessionId, display));
  });

  router.get("/reconciliation", async (req, res) => {
    res.json(
      await listReconciliationTransactions(
        requireToken(req),
        reconciliationQuery.parse(req.query),
      ),
    );
  });

  router.post("/:transactionId/reconcile", async (req, res) => {
    const token = requireToken(req);
    const transactionId = paymentTransactionId.parse(req.params.transactionId);
    const input = reconcilePaymentInput.parse(req.body ?? {});
    res.json(await reconcilePaymentTransaction(token, transactionId, input));
  });

  router.post("/:transactionId/record-return", async (req, res) => {
    const token = requireToken(req);
    const transactionId = paymentTransactionId.parse(req.params.transactionId);
    const { returnReference } = recordBankTransferReturnInput.parse(req.body ?? {});
    res.json(await recordBankTransferReturn(token, transactionId, returnReference));
  });

  router.post("/:transactionId/receipt", async (req, res) => {
    const token = requireToken(req);
    const transactionId = paymentTransactionId.parse(req.params.transactionId);
    res.status(201).json(await issueReceipt(token, transactionId));
  });

  router.get("/:transactionId/receipt", async (req, res) => {
    const token = requireToken(req);
    const transactionId = paymentTransactionId.parse(req.params.transactionId);
    res.json(await readReceipt(token, transactionId));
  });

  router.post("/:transactionId/receipt/reprint", async (req, res) => {
    const token = requireToken(req);
    const transactionId = paymentTransactionId.parse(req.params.transactionId);
    res.json(await reprintReceipt(token, transactionId));
  });

  router.post("/:transactionId/receipt/deliver", async (req, res) => {
    const token = requireToken(req);
    const transactionId = paymentTransactionId.parse(req.params.transactionId);
    const input = receiptDeliveryInput.parse(req.body ?? {});
    res.json(await deliverReceipt(token, transactionId, input, receipt));
  });

  return router;
}

/**
 * Guest customer display read surface mounted at `/api/v1/public/display`
 * outside staff cookie auth and `trustedWrites`. The display token is the only
 * credential, reads are rate limited per address, and every mutating method is
 * rejected with `405 METHOD_NOT_ALLOWED`.
 */
export function publicDisplayRoutes(displayDeps?: DisplaySessionServiceDeps) {
  const router = Router();

  router.use("/:token", (_req, res, next) => {
    res.setHeader("Cache-Control", DISPLAY_CACHE_CONTROL_HEADER);
    next();
  });

  router.get(
    "/:token",
    rateLimit(DISPLAY_GUEST_RATE_LIMIT_PER_MINUTE),
    async (req, res) => {
      const token = displayToken.parse(req.params.token);
      res.json(await readGuestDisplayProjection(token, displayDeps));
    },
  );

  router.all("/:token", (_req, res) => {
    res.setHeader("Allow", "GET, HEAD");
    res.status(405).json(DISPLAY_METHOD_NOT_ALLOWED);
  });

  return router;
}

/**
 * Provider callback routes mounted outside `trustedWrites` and before global
 * `express.json()` so HMAC-SHA256 verification runs against exact raw bytes.
 */
export function paymentWebhookRoutes(paymentConfig: PaymentConfig) {
  const router = Router();

  router.post(
    "/",
    express.raw({
      type: "application/json",
      limit: PAYMENT_WEBHOOK_BODY_LIMIT,
    }),
    async (req, res) => {
      res.set("Cache-Control", "no-store");
      await ingestPaymentWebhook({
        rawBody: Buffer.isBuffer(req.body) ? req.body : undefined,
        signatureHeader: req.headers[PAYMENT_WEBHOOK_SIGNATURE_HEADER],
        timestampHeader: req.headers[PAYMENT_WEBHOOK_TIMESTAMP_HEADER],
        paymentConfig,
      });
      res.status(200).json({ success: true });
    },
  );

  return router;
}
