import { ApiError } from "../../common/api-error.ts";
import { pageResult } from "../../common/pagination.ts";
import { transaction } from "../../database/transaction.ts";
import type { Program, SpecialEvent } from "../../generated/prisma/client.ts";
import { publicationStateFor, publishedProgramContent, publicScheduleSlots } from "../event-schedules/event-schedules.public.ts";
import type { RegistrationClosedReason } from "./constants/public-programs.constants.ts";
import { findEventSeatUsage } from "./event-seat-availability.repository.ts";
import { bookingAllowedFor } from "./program-booking-policy.ts";
import { findPublicProgramArtists, findPublicProgramDetail, findPublicProgramPage, findPublicProgramVenue } from "./public-programs.repository.ts";
import type { PublicProgramQuery } from "./public-programs.schema.ts";

type PublicProgram = Program & {
  specialEvent: SpecialEvent | null;
  publishedScheduleVersion: { snapshot: unknown } | null;
};
type SeatUsage = { arrived: number; held: number };

function closedReason(program: PublicProgram, now: Date, remaining: number): RegistrationClosedReason | null {
  const state = publicationStateFor(program);
  if (state !== "PUBLISHED") return state;
  if (program.endsAt <= now) return "ENDED";
  if (!bookingAllowedFor(program, now)) return "REGISTRATION_CLOSED";
  return remaining === 0 ? "FULL" : null;
}

function summary(
  program: PublicProgram,
  now: Date,
  { arrived, held }: SeatUsage = { arrived: 0, held: 0 },
  content = publishedProgramContent(program, program.publishedScheduleVersion?.snapshot),
) {
  const special = program.kind === "SPECIAL" ? program.specialEvent : null;
  const remaining = Math.max(0, (special?.capacityLimit ?? 0) - arrived - held);
  const reason = special ? closedReason(program, now, remaining) : null;
  return {
    id: program.id,
    name: content.name,
    coverImageUrl: content.coverImageUrl ?? null,
    kind: program.kind,
    startsAt: content.startsAt,
    endsAt: content.endsAt,
    publicationState: publicationStateFor(program),
    surchargePerPerson: special?.surchargePerPerson ?? 0,
    bookingAllowed: special !== null && reason === null,
    registrationClosedReason: reason,
    availability: special ? { capacity: special.capacityLimit, arrived, held, remaining } : null,
  };
}

export function listPublicPrograms(query: PublicProgramQuery, now = new Date()) {
  return transaction(async (tx) => {
    const { rows, total } = await findPublicProgramPage(tx, query, now);
    const visibleVersions = rows.flatMap((row) =>
      publicationStateFor(row) === "PUBLISHED" && row.publishedScheduleVersionId !== null
        ? [row.publishedScheduleVersionId]
        : [],
    );
    const [usage, artists] = await Promise.all([
      findEventSeatUsage(tx, rows.filter(({ kind }) => kind === "SPECIAL").map(({ id }) => id), now),
      findPublicProgramArtists(tx, visibleVersions),
    ]);

    const items = rows.map((row) => {
      const result = summary(row, now, usage.get(row.id));
      const names = result.publicationState === "PUBLISHED" && row.publishedScheduleVersionId !== null
        ? artists.get(row.publishedScheduleVersionId)
        : undefined;
      return { ...result, artistNames: [...(names ?? [])] };
    });
    return pageResult(items, query, total);
  }, "RepeatableRead");
}

export function getPublicProgram(id: number, now = new Date()) {
  return transaction(async (tx) => {
    const program = await findPublicProgramDetail(tx, id);
    const version = program?.publishedScheduleVersion;
    if (!program || version?.programId !== id || version.status !== "PUBLISHED") {
      throw new ApiError(404, "PUBLIC_PROGRAM_NOT_FOUND", "The public program was not found.");
    }
    const content = publishedProgramContent(program, version.snapshot);
    const [usage, venue] = await Promise.all([
      findEventSeatUsage(tx, program.kind === "SPECIAL" ? [id] : [], now),
      findPublicProgramVenue(tx, content.areaId),
    ]);
    const result = summary(program, now, usage.get(id), content);
    return {
      ...result,
      description: content.description,
      venueName: venue?.name ?? null,
      slots: result.publicationState === "PUBLISHED" ? publicScheduleSlots(version.scheduleSlots) : [],
    };
  }, "RepeatableRead");
}
