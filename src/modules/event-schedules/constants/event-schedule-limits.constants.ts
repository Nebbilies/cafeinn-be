export const MAX_SCHEDULE_REASON_LENGTH = 255;
export const MAX_SCHEDULE_STAGE_LENGTH = 50;
export const MAX_SCHEDULE_SLOT_CONTENT_LENGTH = 4_000;
export const MAX_SCHEDULE_SLOTS = 100;
// Leave room for six JSON bytes per UTF-16 code unit in the supported slot notes.
export const MAX_SCHEDULE_DRAFT_BODY_BYTES = 3 * 1024 * 1024;
export const MAX_ASSIGNMENTS_PER_SLOT = 20;
export const MAX_SCHEDULE_ASSIGNMENTS = 100;
