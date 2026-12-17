import { Router } from "express";
import {
  close,
  current,
  handoverPreview,
  open,
  recordCashMovement,
} from "./shifts.controller.ts";

export const shiftRoutes = Router();

shiftRoutes.post("/open", open);
shiftRoutes.post("/current/cash-movements", recordCashMovement);
shiftRoutes.get("/current", current);
shiftRoutes.get("/handover-preview", handoverPreview);
shiftRoutes.post("/:id/close", close);
