import { Router } from "express";
import {
  close,
  current,
  detail,
  handoverPreview,
  list,
  open,
  recordCashMovement,
} from "./shifts.controller.ts";

export const shiftRoutes = Router();

shiftRoutes.post("/open", open);
shiftRoutes.post("/current/cash-movements", recordCashMovement);
shiftRoutes.get("/", list);
shiftRoutes.get("/current", current);
shiftRoutes.get("/handover-preview", handoverPreview);
shiftRoutes.post("/:id/close", close);
// Registered last: the static paths above must win before `:id` is considered.
shiftRoutes.get("/:id", detail);
