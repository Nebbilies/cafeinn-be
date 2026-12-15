import { Router, type Request } from "express";
import { createErrorHandler } from "../../common/middleware/error-handler.ts";
import { resourceId } from "../../common/schemas/resource-id.schema.ts";
import { requireToken } from "../auth/auth-cookie.ts";
import { eventImageBody } from "../images/image-input.ts";
import { MAX_SCHEDULE_DRAFT_BODY_BYTES } from "./constants/event-schedule-limits.constants.ts";
import {
  createDraft, reasonInput, releaseInput, retryInput, revisionInput, saveDraft, schedulePageQuery,
} from "./event-schedules.schema.ts";
import * as schedules from "./event-schedules.service.ts";
import { listNotifications, retryNotification } from "./schedule-notifications.ts";

export const scheduleRoutes = Router({ mergeParams: true });
function programIdFrom(req: Request) {
  return resourceId.parse(req.params.programId);
}
const versions = "/schedule-versions";
export const saveScheduleDraftPath = versions + "/:versionId/draft";
const scheduleImageBody = eventImageBody(MAX_SCHEDULE_DRAFT_BODY_BYTES);
scheduleRoutes.get(versions, async (req, res) => {
  res.json(await schedules.list(requireToken(req), programIdFrom(req), schedulePageQuery.parse(req.query)));
});
scheduleRoutes.post(versions, async (req, res) => {
  res.status(201).json(await schedules.create(requireToken(req), programIdFrom(req), createDraft.parse(req.body)));
});
scheduleRoutes.get(versions + "/:versionId", async (req, res) => {
  res.json(await schedules.detail(requireToken(req), programIdFrom(req), resourceId.parse(req.params.versionId)));
});
scheduleRoutes.put(saveScheduleDraftPath, scheduleImageBody.middleware, async (req, res) => {
  const token = requireToken(req);
  const { fields, image } = await scheduleImageBody.parse(req);
  res.json(await schedules.save(token, programIdFrom(req), resourceId.parse(req.params.versionId), saveDraft.parse(fields), image));
});
scheduleRoutes.get(versions + "/:versionId/checklist", async (req, res) => {
  res.json(await schedules.checklist(requireToken(req), programIdFrom(req), resourceId.parse(req.params.versionId)));
});
for (const action of ["FINALIZE", "PUBLISH"] as const) {
  scheduleRoutes.post(versions + "/:versionId/" + action.toLowerCase(), async (req, res) => {
    res.json(await schedules.transition(requireToken(req), programIdFrom(req),
      resourceId.parse(req.params.versionId), revisionInput.parse(req.body).programRevision, action));
  });
}
scheduleRoutes.post("/schedule-disruptions", async (req, res) => {
  res.json(await schedules.lifecycle(requireToken(req), programIdFrom(req), reasonInput.parse(req.body), "DISRUPT"));
});
scheduleRoutes.post("/cancel", async (req, res) => {
  res.json(await schedules.lifecycle(requireToken(req), programIdFrom(req), reasonInput.parse(req.body), "CANCEL"));
});
scheduleRoutes.post("/schedule-commitment-releases", async (req, res) => {
  res.json(await schedules.release(requireToken(req), programIdFrom(req), releaseInput.parse(req.body)));
});
scheduleRoutes.get("/notifications", async (req, res) => {
  res.json(await listNotifications(requireToken(req), programIdFrom(req), schedulePageQuery.parse(req.query)));
});
scheduleRoutes.post("/notifications/:notificationId/retry", async (req, res) => {
  res.json(await retryNotification(requireToken(req), programIdFrom(req), resourceId.parse(req.params.notificationId),
    retryInput.parse(req.body ?? {}).confirmUncertainAttempt));
});

export const publicScheduleRoutes = Router();
publicScheduleRoutes.get("/:programId/schedule", async (req, res) => {
  res.set("Cache-Control", "no-store");
  res.json(await schedules.publicSchedule(programIdFrom(req)));
});

export const scheduleErrorHandler = createErrorHandler({
  INVALID_INPUT: "Check the schedule request fields and try again.",
  SESSION_REQUIRED: "Sign in with an active staff account to continue.",
  FORBIDDEN: "Your account does not have permission to manage event schedules.",
  PROGRAM_NOT_FOUND: "The program was not found.",
  AREA_NOT_FOUND: "The program area was not found.",
  AREA_UNAVAILABLE: "The program area is not active for events.",
  STALE_PROGRAM: "This program changed. Reload it and try again.",
  DUPLICATE_IDENTIFIER: "A schedule with this identifier already exists.",
});
