import { Router } from "express";
import type { PaymentConfig } from "../../config/env.ts";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  cashCollectionInput,
  paymentOrderId,
  qrIntentInput,
} from "./payments.schema.ts";
import {
  assertCashTenderSufficient,
  collectCash,
  createQrPaymentIntent,
  readOrderPaymentSources,
} from "./payments.service.ts";

export function paymentOrderRoutes(paymentConfig: PaymentConfig) {
  const router = Router();

  router.get("/:orderId/payment-sources", async (req, res) => {
    res.json(
      await readOrderPaymentSources(
        requireToken(req),
        paymentOrderId.parse(req.params.orderId),
      ),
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
