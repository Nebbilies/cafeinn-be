import { Router, urlencoded } from "express";
import { rateLimit } from "../../common/middleware/rate-limit.ts";
import * as controller from "./event-invitations.controller.ts";
import { INVITATION_RESPONSE_LIMIT } from "./constants/event-invitations.constants.ts";

export const invitationStaffRoutes = Router({ mergeParams: true });
invitationStaffRoutes.get("/", controller.list);
invitationStaffRoutes.post("/", controller.create);
invitationStaffRoutes.get("/:invitationId", controller.detail);
invitationStaffRoutes.post("/:invitationId/withdraw", controller.withdraw);
invitationStaffRoutes.post("/:invitationId/retry-email", controller.retry);

export const invitationResponseRoutes = Router();
invitationResponseRoutes.use((_req, res, next) => {
  res.set("Cache-Control", "no-store").set("Referrer-Policy", "no-referrer");
  next();
});
invitationResponseRoutes.head("/:invitationId/:choice", (_req, res) =>
  res.status(200).end(),
);
invitationResponseRoutes.get(
  "/:invitationId/:choice",
  rateLimit(INVITATION_RESPONSE_LIMIT),
  controller.previewResponse,
);
invitationResponseRoutes.post(
  "/:invitationId/:choice",
  rateLimit(INVITATION_RESPONSE_LIMIT),
  urlencoded({ extended: false, limit: "1kb", parameterLimit: 4 }),
  controller.respond,
);
invitationResponseRoutes.use(controller.publicError);
