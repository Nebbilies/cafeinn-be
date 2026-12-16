import { z } from "zod";
import { MAX_UNSIGNED_INT } from "../../common/constants/database-limits.constants.ts";
import { LOCAL_TIME_PATTERN } from "../../common/constants/time.constants.ts";
import { paginationQuery } from "../../common/pagination.ts";
import { instant } from "../../common/schemas/instant.schema.ts";
import { resourceIdValue } from "../../common/schemas/resource-id.schema.ts";
import { ScheduleSlotKind, ScheduleVersionStatus } from "../../generated/prisma/enums.ts";
import { completeProgram, programRules } from "../programs/programs.schema.ts";
import {
  MAX_ASSIGNMENTS_PER_SLOT, MAX_SCHEDULE_ASSIGNMENTS, MAX_SCHEDULE_REASON_LENGTH,
  MAX_SCHEDULE_SLOT_CONTENT_LENGTH, MAX_SCHEDULE_SLOTS, MAX_SCHEDULE_STAGE_LENGTH,
} from "./constants/event-schedule-limits.constants.ts";
import { SCHEDULE_CHECK_STATUSES } from "./constants/event-schedules.constants.ts";

export const schedulePageQuery = paginationQuery;
const reason = z.string().trim().min(1).max(MAX_SCHEDULE_REASON_LENGTH);
export const localTime = z.string().regex(LOCAL_TIME_PATTERN);
export const revisionInput = z.strictObject({
  programRevision: z.int().min(1).max(MAX_UNSIGNED_INT),
});
export const reasonInput = revisionInput.extend({ reason });
export const createDraft = revisionInput.extend({
  baseVersionId: resourceIdValue.optional(),
  reason: reason.optional(),
}).refine((value) => Boolean(value.baseVersionId) === Boolean(value.reason));
export const releaseInput = reasonInput.extend({ invitationId: resourceIdValue });
export const retryInput = z.strictObject({ confirmUncertainAttempt: z.int().positive().optional() });
export const programSnapshot = z.strictObject({
  program: completeProgram,
  musicCutoff: localTime.nullable(),
});
export const storedProgramSnapshot = programSnapshot.extend({
  program: z.strictObject({
    ...completeProgram.shape,
    description: completeProgram.shape.description.or(z.literal("")).describe(
      "An empty description in an existing snapshot must be filled in before finalization.",
    ),
  }).refine(programRules),
});
const assignment = z.strictObject({ artistId: resourceIdValue, invitationId: resourceIdValue });
const slot = z.strictObject({
  id: resourceIdValue.optional(),
  kind: z.enum(ScheduleSlotKind),
  stage: z.string().trim().min(1).max(MAX_SCHEDULE_STAGE_LENGTH),
  startsAt: instant,
  endsAt: instant,
  content: z.string().trim().min(1).max(MAX_SCHEDULE_SLOT_CONTENT_LENGTH).nullable().optional(),
  assignments: z.array(assignment).max(MAX_ASSIGNMENTS_PER_SLOT),
});
export const saveDraft = revisionInput.extend({
  ownerAccountId: resourceIdValue.describe("Account that owns the retained draft; must match the authenticated staff account."),
  snapshot: programSnapshot,
  slots: z.array(slot).max(MAX_SCHEDULE_SLOTS),
}).refine((draft) => draft.slots.reduce((total, slot) => total + slot.assignments.length, 0) <= MAX_SCHEDULE_ASSIGNMENTS, {
  path: ["slots"], message: `A schedule can contain at most ${MAX_SCHEDULE_ASSIGNMENTS} artist assignments.`,
});
export const versionSummary = z.strictObject({
  id: resourceIdValue,
  version: z.int().min(1),
  reason: z.string().nullable(),
  status: z.enum(ScheduleVersionStatus),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});
export const checklistItem = z.strictObject({
  code: z.string(),
  status: z.enum(SCHEDULE_CHECK_STATUSES),
  message: z.string(),
  slotIds: z.array(resourceIdValue),
  artistId: resourceIdValue.optional(),
});
export type ChecklistItem = z.infer<typeof checklistItem>;
export type Snapshot = z.output<typeof programSnapshot>;
export type DraftSlot = z.output<typeof slot>;
