import { Router } from "express";
import * as controller from "./programs.controller.ts";

export const programsRoutes = Router();
programsRoutes.get("/", controller.list);
programsRoutes.get("/:id", controller.detail);
programsRoutes.post("/", controller.programImageBody.middleware, controller.create);
programsRoutes.patch("/:id", controller.programImageBody.middleware, controller.update);
programsRoutes.delete("/:id", controller.remove);

export const recurringBatchRoutes = Router();
recurringBatchRoutes.post("/preview", controller.previewBatch);
recurringBatchRoutes.post("/", controller.programImageBody.middleware, controller.createRecurringBatch);
recurringBatchRoutes.get("/:id", controller.batchDetail);
