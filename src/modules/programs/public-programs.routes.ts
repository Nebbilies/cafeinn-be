import { Router } from "express";
import { createErrorHandler } from "../../common/middleware/error-handler.ts";
import { resourceId } from "../../common/schemas/resource-id.schema.ts";
import { publicProgramQuery } from "./public-programs.schema.ts";
import { getPublicProgram, listPublicPrograms } from "./public-programs.service.ts";

export const publicProgramRoutes = Router();

publicProgramRoutes.get("/", async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await listPublicPrograms(publicProgramQuery.parse(req.query)));
});

publicProgramRoutes.get("/:programId", async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await getPublicProgram(resourceId.parse(req.params.programId)));
});

publicProgramRoutes.use(createErrorHandler({
  INVALID_INPUT: "Check the program ID, Vietnam date range, search, and pagination fields and try again.",
}));
