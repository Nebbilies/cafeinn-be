import { Router } from "express";
import { cancel, create, detail, list, update } from "./expenses.controller.ts";

export const expensesRoutes = Router();

expensesRoutes.get("/", list);
expensesRoutes.post("/", create);
expensesRoutes.get("/:id", detail);
expensesRoutes.patch("/:id", update);
expensesRoutes.post("/:id/cancel", cancel);
