import type { AssignmentStatus, Program, ScheduleSlot, SpecialEvent } from "../../generated/prisma/client.ts";
import { currentSnapshot, readSnapshot } from "./utils/schedule-snapshot.ts";

export function publicationStateFor(program: Pick<Program, "status" | "scheduleDisruptedAt">) {
  if (program.status === "CANCELLED") return "CANCELLED";
  return program.scheduleDisruptedAt ? "UPDATING" : "PUBLISHED";
}

export function publishedProgramContent(
  program: Program & { specialEvent: SpecialEvent | null },
  snapshot: unknown,
) {
  return (readSnapshot(snapshot) ?? currentSnapshot(program)).program;
}

type PublicSlotSource = Pick<ScheduleSlot, "id" | "kind" | "stage" | "content" | "startsAt" | "endsAt"> & {
  artistAssignments: { status: AssignmentStatus; artist: { stageName: string } }[];
};

export function publicScheduleSlots(slots: PublicSlotSource[]) {
  return slots.map((slot) => ({
    id: slot.id, kind: slot.kind, stage: slot.stage, content: slot.content,
    startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString(),
    artists: slot.artistAssignments.filter(({ status }) => status === "PARTICIPATING")
      .map(({ artist }) => artist.stageName),
  }));
}
