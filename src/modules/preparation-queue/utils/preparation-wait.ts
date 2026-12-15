import { ApiError } from "../../../common/api-error.ts";
import { MAX_UNSIGNED_SMALLINT } from "../../../common/constants/database-limits.constants.ts";
import { MILLISECONDS_PER_MINUTE } from "../../../common/constants/time.constants.ts";
import {
  DEFAULT_PREPARATION_WAIT_THRESHOLD_MINUTES,
  PREPARATION_WAIT_THRESHOLD_SETTING_KEY,
} from "../constants/preparation-queue.constants.ts";

export function parseWaitThreshold(value: string | undefined) {
  if (value === undefined) return DEFAULT_PREPARATION_WAIT_THRESHOLD_MINUTES;

  const minutes = Number(value);
  if (!/^\d+$/.test(value) || minutes < 1 || minutes > MAX_UNSIGNED_SMALLINT) {
    throw new ApiError(
      503,
      "PREPARATION_SETTINGS_INVALID",
      `${PREPARATION_WAIT_THRESHOLD_SETTING_KEY} must be an integer from 1 to ${MAX_UNSIGNED_SMALLINT}.`,
    );
  }
  return minutes;
}

export function preparationWaitFields(
  oldestPendingAt: Date | null,
  thresholdMinutes: number,
) {
  return {
    oldestPendingAt: oldestPendingAt?.toISOString() ?? null,
    deadlineAt:
      oldestPendingAt &&
      new Date(
        oldestPendingAt.getTime() + thresholdMinutes * MILLISECONDS_PER_MINUTE,
      ).toISOString(),
  };
}
