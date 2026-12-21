import { Router } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  cashCollectionInput,
  paymentOrderId,
} from "./payments.schema.ts";
import {
  assertCashTenderSufficient,
  collectCash,
  readOrderPaymentSources,
} from "./payments.service.ts";

export const paymentOrderRoutes = Router();

paymentOrderRoutes.get("/:orderId/payment-sources", async (req, res) => {
  res.json(
    await readOrderPaymentSources(
      requireToken(req),
      paymentOrderId.parse(req.params.orderId),
    ),
  );
});

paymentOrderRoutes.post("/:orderId/payments/cash", async (req, res) => {
  const token = requireToken(req);
  const orderId = paymentOrderId.parse(req.params.orderId);
  const input = cashCollectionInput.parse(req.body ?? {});
  assertCashTenderSufficient(input);
  const result = await collectCash(token, orderId, input);
  res.status(result.replayed ? 200 : 201).json(result);
});
