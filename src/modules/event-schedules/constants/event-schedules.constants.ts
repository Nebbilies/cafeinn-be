export const EVENT_MUSIC_CUTOFF_SETTING = "event.musicCutoff";

export const SCHEDULE_NOTIFICATION_LEASE_MS = 120_000;
export const SCHEDULE_NOTIFICATION_BATCH_SIZE = 5;
export const SCHEDULE_NOTIFICATION_POLL_MS = 5_000;
export const PROGRAM_REVISION_LIMIT_MESSAGE = "This program has reached its revision limit.";

export const SCHEDULE_CHECK_STATUSES = ["PASS", "FAIL", "NOT_APPLICABLE"] as const;
export const SCHEDULE_LIFECYCLE_STATES = ["UPDATING", "CANCELLED"] as const;
export const PUBLIC_SCHEDULE_STATES = ["PUBLISHED", ...SCHEDULE_LIFECYCLE_STATES] as const;

export const NON_BLOCKING_DRAFT_CHECKS = new Set<string>([
  "SCHEDULE_GAP", "SCHEDULE_EMPTY", "ARTIST_CONFIRMATION",
]);
export const INVALID_SLOT_CHECKS = new Set<string>([
  "MUSIC_CUTOFF_EXCEEDED", "SLOT_OUTSIDE_PROGRAM",
]);
export const PREPARATION_TIMING_CHECKS = new Set<string>([
  "SLOT_OUTSIDE_PROGRAM", "STAGE_TIME_CONFLICT", "MUSIC_CUTOFF_NOT_CONFIGURED", "MUSIC_CUTOFF_EXCEEDED",
]);
export const PROGRAM_AVAILABILITY_MESSAGES: Readonly<Record<string, string>> = {
  PROGRAM_TIME_CONFLICT: "Another acoustic program overlaps the selected area and time.",
  AREA_NOT_FOUND: "The selected acoustic area could not be found.",
  AREA_UNAVAILABLE: "Select an active acoustic area.",
};
