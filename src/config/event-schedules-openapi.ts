import { z } from "zod";
import {
  imageErrorDescriptions,
  imageMultipartContent,
} from "./image-openapi.ts";
import { MAX_SIGNED_INT } from "../common/constants/database-limits.constants.ts";
import { MAX_SCHEDULE_DRAFT_BODY_BYTES } from "../modules/event-schedules/constants/event-schedule-limits.constants.ts";
import {
  paginationParameters,
  paginatedResponse,
} from "../common/pagination.ts";
import { resourceIdValue } from "../common/schemas/resource-id.schema.ts";
import {
  AssignmentStatus,
  EventNotificationStatus,
  ScheduleSlotKind,
} from "../generated/prisma/enums.ts";
import {
  checklistItem,
  createDraft,
  programSnapshot,
  reasonInput,
  releaseInput,
  retryInput,
  revisionInput,
  saveDraft,
  storedProgramSnapshot,
  versionSummary,
} from "../modules/event-schedules/event-schedules.schema.ts";
import {
  PUBLIC_SCHEDULE_STATES,
  SCHEDULE_LIFECYCLE_STATES,
} from "../modules/event-schedules/constants/event-schedules.constants.ts";

const id = resourceIdValue;
const instant = z.iso.datetime();
const stamp = z
  .strictObject({ employeeId: id.nullable(), at: instant })
  .nullable();
const slot = z.strictObject({
  id,
  kind: z.enum(ScheduleSlotKind),
  stage: z.string(),
  startsAt: instant,
  endsAt: instant,
  content: z.string().nullable(),
});
const assignment = z.strictObject({
  artistId: id,
  invitationId: id.nullable(),
  status: z.enum(AssignmentStatus),
  artistName: z.string(),
  artistEmail: z.string(),
  effectiveStatus: z
    .enum(AssignmentStatus)
    .describe(
      "For drafts, this matches status and reflects the current proposal. A draft assignment without a proposal is NOT_PARTICIPATING.",
    ),
});
const detail = versionSummary.extend({
  programRevision: z.int().positive(),
  snapshot: storedProgramSnapshot.nullable(),
  slots: z.array(slot.extend({ assignments: z.array(assignment) })),
  finalized: stamp,
  published: stamp,
});
const delivery = z.strictObject({ queued: z.int().nonnegative() });
const transition = z.strictObject({ version: detail, delivery });
const publicState = z.enum(PUBLIC_SCHEDULE_STATES);
const lifecycle = z.strictObject({
  publicationState: z.enum(SCHEDULE_LIFECYCLE_STATES),
  bookingAllowed: z.literal(false),
  programRevision: z.int().positive(),
  delivery,
});
const notification = z.strictObject({
  id,
  event: z.string(),
  versionId: id.nullable(),
  recipient: z.string(),
  status: z.union([z.enum(EventNotificationStatus), z.literal("SUPERSEDED")]),
  attempts: z.int().nonnegative(),
  lastAttemptAt: instant.nullable(),
  createdAt: instant,
});
const errorEnvelope = z.strictObject({
  error: z.strictObject({ code: z.string(), message: z.string().min(1) }),
});

function json(schema: z.ZodType, io: "input" | "output" = "output") {
  return {
    "application/json": {
      schema: z.toJSONSchema(schema, { target: "openapi-3.0", io }),
    },
  };
}
const errorDescriptions = {
  400: "Invalid path, query, or body. Example code INVALID_INPUT.",
  401: "Staff session required. Code SESSION_REQUIRED.",
  403: "Permission or staff request origin rejected. Codes FORBIDDEN, ORIGIN_REJECTED.",
  404: "Program or scoped resource not found.",
  409: "State or revision conflict, missing music cutoff, or failed checklist. PROGRAM_NOT_ELIGIBLE indicates an ended or cancelled program. PROGRAM_REVISION_LIMIT indicates an exhausted program revision. NOTIFICATION_SUPERSEDED indicates an obsolete publication notice. EVENT_CAPACITY_BELOW_ARRIVALS indicates a replacement capacity below the admitted guest count.",
  413: "The request body exceeds the size limit.",
  422: "An interval, slot identity, program area, or matching proposal is invalid.",
  500: "An unexpected error occurred.",
};

function operation(
  operationId: string,
  summary: string,
  output: z.ZodType,
  options: {
    input?: z.ZodType;
    created?: boolean;
    optionalBody?: boolean;
    public?: boolean;
    page?: boolean;
    pathId?: "versionId" | "notificationId";
    mutation?: boolean;
    notFound?: string;
    maxBodyBytes?: number;
    imageFieldsDescription?: string;
  } = {},
) {
  const parameters: Record<string, unknown>[] = [
    "programId",
    ...(options.pathId ? [options.pathId] : []),
  ].map((name) => ({
    name,
    in: "path",
    required: true,
    schema: { type: "integer", minimum: 1, maximum: MAX_SIGNED_INT },
  }));
  if (options.page) {
    for (const [name, schema] of Object.entries(paginationParameters)) {
      parameters.push({
        name,
        in: "query",
        required: false,
        schema: z.toJSONSchema(schema, { target: "openapi-3.0", io: "input" }),
      });
    }
  }
  const codes: (keyof typeof errorDescriptions)[] = [400, 404, 500];
  if (!options.public) codes.push(401, 403);
  if (options.mutation) codes.push(409, 413, 422);
  return {
    operationId,
    summary,
    tags: ["Event schedules"],
    parameters,
    ...(options.public
      ? { security: [] }
      : {
          description: "Requires events.manage.",
          security: [{ staffCookie: [] }],
        }),
    ...(options.input && {
      requestBody: {
        required: !options.optionalBody,
        content: {
          ...json(options.input, "input"),
          ...(options.imageFieldsDescription &&
            imageMultipartContent(options.imageFieldsDescription)),
        },
        ...(options.maxBodyBytes && {
          description:
            "Maximum JSON body size in bytes is " + options.maxBodyBytes + ".",
        }),
      },
    }),
    responses: {
      [options.created ? 201 : 200]: {
        description: summary,
        content: json(output),
      },
      ...Object.fromEntries(
        codes.map((code) => [
          code,
          {
            description:
              code === 404 && options.notFound
                ? options.notFound
                : errorDescriptions[code],
            content: json(errorEnvelope),
          },
        ]),
      ),
      ...(options.imageFieldsDescription &&
        Object.fromEntries(
          Object.entries(imageErrorDescriptions).map(([code, description]) => [
            code,
            { description, content: json(errorEnvelope) },
          ]),
        )),
    },
  };
}

const base = "/api/v1/programs/{programId}";
const versions = base + "/schedule-versions";
const version = versions + "/{versionId}";
const scoped = { pathId: "versionId" } as const;

export const eventSchedulePaths = {
  [versions]: {
    get: operation(
      "listScheduleVersions",
      "List schedule versions newest first",
      paginatedResponse(versionSummary),
      { page: true },
    ),
    post: operation(
      "createScheduleDraft",
      "Create an initial draft or branch a finalized version with a reason",
      detail,
      { input: createDraft, created: true, mutation: true },
    ),
  },
  [version]: {
    get: operation(
      "getScheduleVersion",
      "Read a schedule version",
      detail,
      scoped,
    ),
  },
  [version + "/draft"]: {
    put: operation(
      "saveScheduleDraft",
      "Replace the latest draft contents",
      detail,
      {
        ...scoped,
        input: saveDraft,
        mutation: true,
        maxBodyBytes: MAX_SCHEDULE_DRAFT_BODY_BYTES,
        imageFieldsDescription:
          "JSON encoded draft fields using the same schema as the JSON request, including required ownerAccountId. " +
          "The ownerAccountId must match the authenticated staff account. Leave snapshot.program.coverImageUrl unset or null when sending a file.",
      },
    ),
  },
  [version + "/checklist"]: {
    get: operation(
      "getScheduleChecklist",
      "Review BM14 conditions and blocking reasons",
      z.strictObject({
        versionId: id,
        items: z.array(checklistItem),
        canFinalize: z.boolean(),
        canPublish: z.boolean(),
      }),
      scoped,
    ),
  },
  [version + "/finalize"]: {
    post: operation(
      "finalizeScheduleVersion",
      "Freeze the latest valid draft",
      transition,
      { ...scoped, input: revisionInput, mutation: true },
    ),
  },
  [version + "/publish"]: {
    post: operation(
      "publishScheduleVersion",
      "Publish the latest eligible finalized version",
      transition,
      { ...scoped, input: revisionInput, mutation: true },
    ),
  },
  [base + "/schedule-disruptions"]: {
    post: operation(
      "disruptSchedule",
      "Pause new reservations and show the program as updating",
      lifecycle,
      { input: reasonInput, mutation: true },
    ),
  },
  [base + "/cancel"]: {
    post: operation(
      "cancelProgram",
      "Cancel the program and unadmitted reservation places",
      lifecycle,
      { input: reasonInput, mutation: true },
    ),
  },
  [base + "/schedule-commitment-releases"]: {
    post: operation(
      "releaseScheduleCommitment",
      "Release a confirmed artist commitment and retain its original response",
      z.strictObject({
        invitationId: id,
        programRevision: z.int().positive(),
        delivery,
      }),
      { input: releaseInput, mutation: true },
    ),
  },
  [base + "/notifications"]: {
    get: operation(
      "listScheduleNotifications",
      "List schedule notification delivery records",
      paginatedResponse(notification),
      { page: true },
    ),
  },
  [base + "/notifications/{notificationId}/retry"]: {
    post: operation(
      "retryScheduleNotification",
      "Retry the frozen message for this recipient and version",
      notification,
      {
        pathId: "notificationId",
        optionalBody: true,
        input: retryInput,
        mutation: true,
      },
    ),
  },
  "/api/v1/public/programs/{programId}/schedule": {
    get: operation(
      "getPublicProgramSchedule",
      "Read the effective public schedule and reservation state",
      z.strictObject({
        programId: id,
        versionId: id,
        publicationState: publicState,
        program: programSnapshot.shape.program.safeExtend({
          description: z.string(),
        }),
        slots: z.array(slot.extend({ artists: z.array(z.string()) })),
        bookingAllowed: z.boolean(),
      }),
      {
        public: true,
        notFound:
          "Program missing or without an explicitly published schedule version.",
      },
    ),
  },
};
