import { Router } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  openOrderQuery,
  orderEntryInput,
  orderId,
  orderItemEditInput,
  orderItemId,
  orderItemsInput,
} from "./orders.schema.ts";
import {
  appendOrderItems,
  createOrder,
  editOrderItem,
  readOpenOrder,
  readOrderDetail,
} from "./orders.service.ts";

export const orderRoutes = Router();

// Registered first: the literal `open` segment must never be parsed as an order ID.
orderRoutes.get("/open", async (req, res) => {
  res.json(await readOpenOrder(requireToken(req), openOrderQuery.parse(req.query)));
});

orderRoutes.post("/", async (req, res) => {
  const result = await createOrder(
    requireToken(req),
    orderEntryInput.parse(req.body ?? {}),
  );
  res.status(result.created ? 201 : 200).json(result);
});

orderRoutes.post("/:id/items", async (req, res) => {
  const result = await appendOrderItems(
    requireToken(req),
    orderId.parse(req.params.id),
    orderItemsInput.parse(req.body ?? {}),
  );
  res.status(result.replayed ? 200 : 201).json({ order: result.order });
});

orderRoutes.patch("/:id/items/:itemId", async (req, res) => {
  res.json(
    await editOrderItem(
      requireToken(req),
      orderId.parse(req.params.id),
      orderItemId.parse(req.params.itemId),
      orderItemEditInput.parse(req.body ?? {}),
    ),
  );
});

orderRoutes.get("/:id", async (req, res) => {
  res.json(await readOrderDetail(requireToken(req), orderId.parse(req.params.id)));
});
