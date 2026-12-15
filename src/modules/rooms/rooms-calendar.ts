import {
  MILLISECONDS_PER_MINUTE,
  VIETNAM_OFFSET,
  VIETNAM_OFFSET_MS,
} from '../../common/constants/time.constants.ts';
import { overlaps, type TimeWindow } from '../../common/utils/time-interval.ts';

export const ROOM_DAY_START_TIME = '07:00';
export const ROOM_DAY_END_TIME = '23:00';
export const ROOM_SLOT_MINUTES = 30;
export const ROOM_DAY_SLOT_COUNT = 32;

/** One half-hour cell of the customer-visible room day. */
export type RoomSlot = {
  startTime: string;
  endTime: string;
  startsAt: string;
  endsAt: string;
  available: boolean;
};

/** Half-open `[07:00, 23:00)` opening day of the requested Asia/Ho_Chi_Minh calendar date. */
export function roomDayInterval(date: string): TimeWindow {
  return {
    start: new Date(`${date}T${ROOM_DAY_START_TIME}:00${VIETNAM_OFFSET}`),
    end: new Date(`${date}T${ROOM_DAY_END_TIME}:00${VIETNAM_OFFSET}`),
  };
}

/** Local `HH:MM` label of an instant on the fixed business offset. */
function businessClockTime(instant: Date): string {
  return new Date(instant.getTime() + VIETNAM_OFFSET_MS)
    .toISOString()
    .slice(11, 16);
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
