import type { TimeWindow } from "../../../common/utils/time-interval.ts";
import type { Program, SpecialEvent } from "../../../generated/prisma/client.ts";
import type { DraftSlotForStorage, StoredVersion } from "../event-schedules.repository.ts";
import { storedProgramSnapshot, type Snapshot } from "../event-schedules.schema.ts";

export function currentSnapshot(program: Program & { specialEvent: SpecialEvent | null }): Snapshot {
  const special = program.specialEvent;
  return {
    musicCutoff: null,
    program: {
      name: program.name, description: program.description ?? "",
      coverImageUrl: program.coverImageUrl, kind: program.kind, areaId: program.areaId,
      startsAt: program.startsAt.toISOString(), endsAt: program.endsAt.toISOString(),
      ...(special && { specialEvent: {
        capacityLimit: special.capacityLimit, surchargePerPerson: special.surchargePerPerson,
        registrationDeadline: special.registrationDeadline.toISOString(),
        cancellationDeadline: special.cancellationDeadline.toISOString(), holdMinutes: special.holdMinutes,
      } }),
    },
  };
}

export function readSnapshot(value: unknown) {
  const parsed = storedProgramSnapshot.safeParse(value);
  return parsed.success ? parsed.data : null;
}

export function scheduleWindow(program: { startsAt: string | Date; endsAt: string | Date }): TimeWindow {
  return { start: new Date(program.startsAt), end: new Date(program.endsAt) };
}

export function scheduleTimeChanged(before: TimeWindow, after: TimeWindow) {
  return before.start.getTime() !== after.start.getTime() || before.end.getTime() !== after.end.getTime();
}

export function slotsFromVersion(version: StoredVersion) {
  return version.scheduleSlots.map((slot) => ({
    id: slot.id, kind: slot.kind, stage: slot.stage, content: slot.content,
    startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString(),
    assignments: slot.artistAssignments.flatMap(({ artistId, invitationId }) =>
      invitationId === null ? [] : [{ artistId, invitationId }]),
  }));
}

export function slotsForReplacement(version: StoredVersion): DraftSlotForStorage[] {
  return version.scheduleSlots.map((slot) => ({
    kind: slot.kind, stage: slot.stage, content: slot.content,
    startsAt: slot.startsAt.toISOString(), endsAt: slot.endsAt.toISOString(),
    assignments: slot.artistAssignments.map(({ artistId, invitationId }) => ({ artistId, invitationId })),
  }));
}
