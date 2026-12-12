import { VIETNAM_OFFSET } from "../../../common/constants/time.constants.ts";
import { overlaps, validInterval, vietnamDate } from "../../../common/utils/time-interval.ts";
import { localTime, type ChecklistItem, type DraftSlot, type Snapshot } from "../event-schedules.schema.ts";

export function check(
  code: string, status: ChecklistItem["status"], message: string,
  slotIds: number[] = [], artistId?: number,
): ChecklistItem {
  return { code, status, message, slotIds, ...(artistId === undefined ? {} : { artistId }) };
}

function ids(...slots: DraftSlot[]) {
  return slots.flatMap((slot) => slot.id === undefined ? [] : [slot.id]);
}

export function scheduleChecks(snapshot: Snapshot, slots: DraftSlot[], venueCutoff: string | undefined) {
  const checks: ChecklistItem[] = [];
  const start = new Date(snapshot.program.startsAt);
  const end = new Date(snapshot.program.endsAt);
  const timed = slots.map((slot) => ({
    slot, startsAt: new Date(slot.startsAt), endsAt: new Date(slot.endsAt),
  })).toSorted((a, b) => a.startsAt.getTime() - b.startsAt.getTime());
  const cutoff = localTime.safeParse(venueCutoff);
  const music = timed.filter(({ slot }) => slot.kind === "SOUNDCHECK" || slot.kind === "PERFORMANCE");
  if (!music.length) {
    checks.push(check("MUSIC_CUTOFF", "NOT_APPLICABLE", "This schedule has no music slots."));
  } else if (!cutoff.success) {
    checks.push(check("MUSIC_CUTOFF_NOT_CONFIGURED", "FAIL", "Configure the cafe's music cutoff before saving music slots."));
  } else {
    const earlier = snapshot.musicCutoff !== null && snapshot.musicCutoff < cutoff.data
      ? snapshot.musicCutoff : cutoff.data;
    const limit = new Date(vietnamDate(start) + "T" + earlier + ":00" + VIETNAM_OFFSET);
    for (const { slot, endsAt } of music) {
      if (endsAt > limit) checks.push(check("MUSIC_CUTOFF_EXCEEDED", "FAIL",
        "A music slot ends after " + earlier + " Vietnam time.", ids(slot)));
    }
    if (!checks.length) checks.push(check("MUSIC_CUTOFF", "PASS", "Music slots end by " + earlier + " Vietnam time."));
  }

  const stageEnds = new Map<string, Date>();
  const artistEnds = new Map<number, (typeof timed)[number]>();
  for (const current of timed) {
    const { slot, startsAt, endsAt } = current;
    const stage = slot.stage.toLowerCase();
    if (!validInterval(startsAt, endsAt) || startsAt < start || endsAt > end) {
      checks.push(check("SLOT_OUTSIDE_PROGRAM", "FAIL", "A slot must fit inside the program.", ids(slot)));
    }
    const priorEnd = stageEnds.get(stage);
    if (priorEnd && startsAt < priorEnd) checks.push(check("STAGE_TIME_CONFLICT", "FAIL", "Slots overlap on " + slot.stage + ".", ids(slot)));
    if (startsAt > start && (!priorEnd || startsAt > priorEnd)) checks.push(check("SCHEDULE_GAP", "FAIL", "Fill the gap on " + slot.stage + " or add an intentional break.", ids(slot)));
    if (!priorEnd || endsAt > priorEnd) stageEnds.set(stage, endsAt);
    if (slot.assignments.length && slot.kind !== "PERFORMANCE" && slot.kind !== "SOUNDCHECK") {
      checks.push(check("ASSIGNMENT_SLOT_KIND", "FAIL", "Assign artists to performance or soundcheck slots.", ids(slot)));
    }
    const seen = new Set<number>();
    for (const { artistId } of slot.assignments) {
      const previous = artistEnds.get(artistId);
      if (seen.has(artistId) || (previous && overlaps(previous, current))) {
        checks.push(check("ARTIST_TIME_CONFLICT", "FAIL", "An artist is assigned to overlapping slots.", ids(slot), artistId));
      }
      seen.add(artistId);
      if (!previous || endsAt > previous.endsAt) artistEnds.set(artistId, current);
    }
  }
  for (const [stage, lastEnd] of stageEnds) {
    if (lastEnd < end) checks.push(check("SCHEDULE_GAP", "FAIL", "Fill the gap at the end of " + stage + " or add an intentional break."));
  }
  if (!slots.length) checks.push(check("SCHEDULE_EMPTY", "FAIL", "Add at least one slot before finalizing."));
  if (slots.length && !checks.some(({ code }) => code === "SCHEDULE_GAP")) {
    checks.push(check("GAP_COVERAGE", "PASS", "The applicable stages have continuous coverage."));
  }
  if (slots.length && !checks.some(({ code }) => code === "STAGE_TIME_CONFLICT")) {
    checks.push(check("STAGE_OVERLAP", "PASS", "Slots do not overlap on the same stage."));
  }
  return checks;
}
