import { Router } from "express";
import type { ErrorRequestHandler } from "express";
import { requireToken } from "../auth/auth-cookie.ts";
import {
  preparationOrderId,
  preparationQuery,
  prepareRequest,
} from "./preparation-queue.schema.ts";
import {
  getPreparation,
  listPreparation,
  PreparationQuantityError,
  prepareOrder,
} from "./preparation-queue.service.ts";

export const preparationRoutes = Router();

preparationRoutes.get("/", async (req, res) => {
  res.json(
    await listPreparation(requireToken(req), preparationQuery.parse(req.query)),
  );
});

preparationRoutes.get("/:orderId", async (req, res) => {
  res.json(
    await getPreparation(
      requireToken(req),
      preparationOrderId.parse(req.params.orderId),
    ),
  );
});

preparationRoutes.post("/:orderId/prepare", async (req, res) => {
  res.json(
    await prepareOrder(
      requireToken(req),
      preparationOrderId.parse(req.params.orderId),
      prepareRequest.parse(req.body),
    ),
  );
});

const quantityErrorHandler: ErrorRequestHandler = (
  error: unknown,
  _req,
  res,
  next,
) => {
  if (!(error instanceof PreparationQuantityError) || res.headersSent)
    return next(error);
  res.status(error.status).json({
    error: {
      code: error.code,
      message: "The requested quantity exceeds the current remainder.",
      orderItemId: error.orderItemId,
      remainingQuantity: error.remainingQuantity,
    },
  });
};
preparationRoutes.use(quantityErrorHandler);
