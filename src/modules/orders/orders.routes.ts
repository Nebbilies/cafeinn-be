import { Router } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import { openOrderQuery, orderId } from "./orders.schema.ts";
import { readOpenOrder, readOrderDetail } from "./orders.service.ts";

export const orderRoutes = Router();

// Registered first: the literal `open` segment must never be parsed as an order ID.
orderRoutes.get("/open", async (req, res) => {
  res.json(await readOpenOrder(requireToken(req), openOrderQuery.parse(req.query)));
});

orderRoutes.get("/:id", async (req, res) => {
  res.json(await readOrderDetail(requireToken(req), orderId.parse(req.params.id)));
});
