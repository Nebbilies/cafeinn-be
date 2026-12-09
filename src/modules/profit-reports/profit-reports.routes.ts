import { Router } from "express";
import {
  check,
  create,
  detail,
  download,
  expenseSummary,
  list,
  revenueSummary,
} from "./profit-reports.controller.ts";

export const profitReportsRoutes = Router();
profitReportsRoutes.get("/", list);
profitReportsRoutes.post("/", create);
profitReportsRoutes.get("/expense-summary", expenseSummary);
profitReportsRoutes.get("/revenue-summary", revenueSummary);
profitReportsRoutes.get("/:id", detail);
profitReportsRoutes.post("/:id/check", check);
profitReportsRoutes.get("/:id/export", download);
