import { Router } from "express";
import { open } from "./shifts.controller.ts";

export const shiftRoutes = Router();

shiftRoutes.post("/open", open);
