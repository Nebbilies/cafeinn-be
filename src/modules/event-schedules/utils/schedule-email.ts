import type { DraftSlot, Snapshot } from "../event-schedules.schema.ts";

export function scheduleEmail(snapshot: Snapshot, slots: DraftSlot[]) {
  return [snapshot.program.name, ...slots.map((slot) =>
    [slot.startsAt, slot.endsAt, slot.stage, slot.kind, slot.content].filter(Boolean).join(" | "))].join("\n");
}
