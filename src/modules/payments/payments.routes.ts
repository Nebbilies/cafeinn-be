import { Router } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import { paymentOrderId } from "./payments.schema.ts";
import { readOrderPaymentSources } from "./payments.service.ts";

export const paymentOrderRoutes = Router();

paymentOrderRoutes.get("/:orderId/payment-sources", async (req, res) => {
  res.json(
    await readOrderPaymentSources(
      requireToken(req),
      paymentOrderId.parse(req.params.orderId),
    ),
  );
});
