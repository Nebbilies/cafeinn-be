import {
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_MINUTE,
  VIETNAM_OFFSET,
  VIETNAM_OFFSET_MS,
} from '../../common/constants/time.constants.ts';
import { overlaps, vietnamDate, type TimeWindow } from '../../common/utils/time-interval.ts';

export const ROOM_DAY_START_TIME = '07:00';
export const ROOM_DAY_END_TIME = '23:00';
export const ROOM_SLOT_MINUTES = 30;
export const ROOM_DAY_SLOT_COUNT = 32;
const ROOM_SLOT_MS = ROOM_SLOT_MINUTES * MILLISECONDS_PER_MINUTE;

/** End of the half-hour cell containing `instant` (strictly greater than `instant`). */
export function nextHalfHourBoundary(instant: Date): Date {
  return new Date((Math.floor(instant.getTime() / ROOM_SLOT_MS) + 1) * ROOM_SLOT_MS);
}

/** A 24-hour `HH:MM` on a half-hour boundary. */
export const ROOM_SLOT_TIME_PATTERN = /^(?:[01]\d|2[0-3]):(?:00|30)$/;
export const ROOM_OPENING_MINUTES = 7 * 60;
export const ROOM_CLOSING_MINUTES = 23 * 60;

/** Minutes since local midnight of a 24-hour `HH:MM`, or null when malformed. */
export function roomClockMinutes(value: string): number | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(value);
  if (match === null) return null;
  return Number(match[1]) * 60 + Number(match[2]);
}

/** One half-hour cell of the customer-visible room day. */
export type RoomSlot = {
  startTime: string;
  endTime: string;
  startsAt: string;
  endsAt: string;
  available: boolean;
};

/** Advisory price of a requested window; never a final charge. */
export type RoomEstimate = {
  amount: number;
  billableMinutes: number;
  roundingMinutes: number;
  minimumDurationMinutes: number;
  estimated: true;
};

/**
 * Prices a window from the room's rate card: the window or the minimum duration, whichever is
 * longer, rounded up to the room's billing step, then prorated from the hourly rate.
 */
export function estimateRoomPrice(input: {
  hourlyRate: number;
  minimumDurationMinutes: number;
  roundingMinutes: number;
  durationMinutes: number;
}): RoomEstimate {
  const effectiveMinutes = Math.max(
    input.durationMinutes,
    input.minimumDurationMinutes,
  );
  const billableMinutes =
    Math.ceil(effectiveMinutes / input.roundingMinutes) * input.roundingMinutes;
  return {
    amount: Math.round((billableMinutes * input.hourlyRate) / 60),
    billableMinutes,
    roundingMinutes: input.roundingMinutes,
    minimumDurationMinutes: input.minimumDurationMinutes,
    estimated: true,
  };
}

/** Half-open `[07:00, 23:00)` opening day of the requested Asia/Ho_Chi_Minh calendar date. */
export function roomDayInterval(date: string): TimeWindow {
  return {
    start: new Date(`${date}T${ROOM_DAY_START_TIME}:00${VIETNAM_OFFSET}`),
    end: new Date(`${date}T${ROOM_DAY_END_TIME}:00${VIETNAM_OFFSET}`),
  };
}

/** Half-open `[startTime, endTime)` requested window of an Asia/Ho_Chi_Minh calendar date. */
export function roomWindowInterval(
  date: string,
  startTime: string,
  endTime: string,
): TimeWindow {
  return {
    start: new Date(`${date}T${startTime}:00${VIETNAM_OFFSET}`),
    end: new Date(`${date}T${endTime}:00${VIETNAM_OFFSET}`),
  };
}

/** Local `HH:MM` label of an instant on the fixed business offset. */
function businessClockTime(instant: Date): string {
  return new Date(instant.getTime() + VIETNAM_OFFSET_MS)
    .toISOString()
    .slice(11, 16);
}

/** Asia/Ho_Chi_Minh calendar date `days` after `date`; a negative offset walks backwards. */
export function addVietnamDays(date: string, days: number): string {
  return vietnamDate(
    new Date(
      Date.parse(`${date}T00:00:00${VIETNAM_OFFSET}`) +
        days * MILLISECONDS_PER_DAY,
    ),
  );
}

/**
 * Builds the fixed 32 half-hour cells of the opening day. A cell is unavailable exactly when an
 * effective busy interval intersects it, so adjacent stays leave the boundary cells free.
 */
export function buildRoomDaySlots(
  interval: TimeWindow,
  busyIntervals: readonly { startsAt: Date; endsAt: Date }[],
): RoomSlot[] {
  const slots: RoomSlot[] = [];
  for (let index = 0; index < ROOM_DAY_SLOT_COUNT; index += 1) {
    const startsAt = new Date(
      interval.start.getTime() +
        index * ROOM_SLOT_MINUTES * MILLISECONDS_PER_MINUTE,
    );
    const endsAt = new Date(
      startsAt.getTime() + ROOM_SLOT_MINUTES * MILLISECONDS_PER_MINUTE,
    );
    slots.push({
      startTime: businessClockTime(startsAt),
      endTime: businessClockTime(endsAt),
      startsAt: startsAt.toISOString(),
      endsAt: endsAt.toISOString(),
      available: !busyIntervals.some((busy) =>
        overlaps(busy, { startsAt, endsAt }),
      ),
    });
  }
  return slots;
}
