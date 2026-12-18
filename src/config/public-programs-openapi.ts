import { z } from "zod";
import { paginatedResponse, paginationParameters } from "../common/pagination.ts";
import { resourceIdValue } from "../common/schemas/resource-id.schema.ts";
import { ProgramKind, ScheduleSlotKind } from "../generated/prisma/enums.ts";
import { PUBLIC_SCHEDULE_STATES } from "../modules/event-schedules/constants/event-schedules.constants.ts";
import { REGISTRATION_CLOSED_REASONS } from "../modules/programs/constants/public-programs.constants.ts";
import { publicProgramFilters } from "../modules/programs/public-programs.schema.ts";

const count = z.int().nonnegative();
const instant = z.iso.datetime();
const summary = z.strictObject({
  id: resourceIdValue, name: z.string(), coverImageUrl: z.string().nullable(),
  kind: z.enum(ProgramKind), startsAt: instant, endsAt: instant,
  publicationState: z.enum(PUBLIC_SCHEDULE_STATES), surchargePerPerson: count,
  bookingAllowed: z.boolean(), registrationClosedReason: z.enum(REGISTRATION_CLOSED_REASONS).nullable(),
  availability: z.strictObject({ capacity: count, arrived: count, held: count, remaining: count }).nullable(),
});
const listItem = summary.extend({
  artistNames: z.array(z.string()).describe("Distinct performing stage names from the public schedule, in appearance order. Empty while updating or cancelled."),
});
const detail = summary.extend({
  venueName: z.string().nullable().describe("Venue from the published program."),
  description: z.string(),
  slots: z.array(z.strictObject({
    id: resourceIdValue, kind: z.enum(ScheduleSlotKind), stage: z.string(), content: z.string().nullable(),
    startsAt: instant, endsAt: instant, artists: z.array(z.string()),
  })),
});
const schema = (value: z.ZodType, io: "input" | "output" = "output") =>
  z.toJSONSchema(value, { target: "openapi-3.0", io });
const json = (value: z.ZodType) => ({ "application/json": { schema: schema(value) } });
const errorEnvelope = z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string() }) });
const errors = {
  400: { description: "Invalid public program request. Code INVALID_INPUT.", content: json(errorEnvelope) },
  500: { description: "Unexpected error. Code INTERNAL_ERROR.", content: json(errorEnvelope) },
};
const publicOperation = { tags: ["Public programs"], security: [] };
const path = "/api/v1/public/programs";

export const publicProgramPaths = {
  [path]: { get: {
    ...publicOperation,
    operationId: "listPublicPrograms", summary: "Find public programs that have not ended",
    description: "Date bounds are inclusive Vietnam start dates. Search matches a program name or visible stage name. Previously published cancelled programs remain listed until their scheduled end. Results are ordered by start time and ID.",
    parameters: Object.entries({ ...publicProgramFilters, ...paginationParameters }).map(([name, value]) => ({
      name, in: "query", required: false, schema: schema(value, "input"),
    })),
    responses: { 200: { description: "Filtered public programs", content: json(paginatedResponse(listItem)) }, ...errors },
  } },
  [path + "/{programId}"]: { get: {
    ...publicOperation,
    operationId: "getPublicProgram", summary: "Read a program that has been published",
    description: "Previously published programs remain accessible after their scheduled end, with registration closed. Recurring programs have zero surcharge and null availability. Availability for special events is an advisory snapshot.",
    parameters: [{ name: "programId", in: "path", required: true, schema: schema(resourceIdValue, "input") }],
    responses: {
      200: { description: "Public program details and schedule", content: json(detail) },
      404: { description: "The program is missing or has never been published. Code PUBLIC_PROGRAM_NOT_FOUND.", content: json(errorEnvelope) },
      ...errors,
    },
  } },
};
