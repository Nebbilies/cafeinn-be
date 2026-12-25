import { Router } from "express";
import {
  approve,
  create,
  detail,
  list,
  reject,
} from "./charge-adjustments.controller.ts";

/**
 * Staff charge-adjustment routes mounted under `/api/v1/charge-adjustments`
 * inside `trustedWrites`, so foreign-origin mutations are rejected before any
 * business logic runs.
 */
export const chargeAdjustmentRoutes = Router();

chargeAdjustmentRoutes.get("/", list);
chargeAdjustmentRoutes.post("/", create);
chargeAdjustmentRoutes.get("/:id", detail);
chargeAdjustmentRoutes.post("/:id/approve", approve);
chargeAdjustmentRoutes.post("/:id/reject", reject);
