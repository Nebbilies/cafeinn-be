import { Router } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  itemCancellationInput,
  itemCancellationItemId,
  orderCancelInput,
  orderCancellationOrderId,
} from "./refunds.schema.ts";
import { cancelOrder, cancelOrderItem } from "./refunds.service.ts";

export const orderCancellationRoutes = Router();

orderCancellationRoutes.post(
  "/:orderId/items/:itemId/cancellations",
  async (req, res) => {
    const token = requireToken(req);
    const orderId = orderCancellationOrderId.parse(req.params.orderId);
    const itemId = itemCancellationItemId.parse(req.params.itemId);
    const input = itemCancellationInput.parse(req.body ?? {});
    const result = await cancelOrderItem(token, orderId, itemId, input);
    res.status(result.replayed ? 200 : 201).json(result);
  },
);

orderCancellationRoutes.post("/:orderId/cancel", async (req, res) => {
  const token = requireToken(req);
  const orderId = orderCancellationOrderId.parse(req.params.orderId);
  const input = orderCancelInput.parse(req.body ?? {});
  res.json(await cancelOrder(token, orderId, input));
});
