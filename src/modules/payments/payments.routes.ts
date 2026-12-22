import express, { Router } from "express";
import type { PaymentConfig } from "../../config/env.ts";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  PAYMENT_WEBHOOK_BODY_LIMIT,
  PAYMENT_WEBHOOK_SIGNATURE_HEADER,
  PAYMENT_WEBHOOK_TIMESTAMP_HEADER,
} from "./payments.constants.ts";
import {
  cashCollectionInput,
  paymentOrderId,
  paymentSourcesQuery,
  paymentTransactionId,
  qrIntentInput,
  reconcilePaymentInput,
  reconciliationQuery,
  recordBankTransferReturnInput,
} from "./payments.schema.ts";
import {
  assertCashTenderSufficient,
  collectCash,
  createQrPaymentIntent,
  readOrderPaymentSources,
} from "./payments.service.ts";
import {
  listReconciliationTransactions,
  reconcilePaymentTransaction,
  recordBankTransferReturn,
} from "./payments.reconciliation.service.ts";
import { ingestPaymentWebhook } from "./payments.webhook.service.ts";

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

/** Staff reconciliation queue and one-shot manual resolution routes. */
export function paymentRoutes() {
  const router = Router();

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
