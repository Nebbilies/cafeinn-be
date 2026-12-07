import { MILLISECONDS_PER_DAY, MILLISECONDS_PER_HOUR, MILLISECONDS_PER_MINUTE, VIETNAM_OFFSET_MS } from '../../../common/constants/time.constants.ts';
import { ROOM_OPEN_OFFSET_MS, ROOM_SLOT_COUNT, ROOM_SLOT_DURATION_MS } from '../operational-metrics.constants.ts';

export type RoomInterval = { start: number; end: number };

export function addSlotTime({ start, end }: RoomInterval, totals: number[]) {
  let midnight = Math.floor((start + VIETNAM_OFFSET_MS) / MILLISECONDS_PER_DAY) * MILLISECONDS_PER_DAY - VIETNAM_OFFSET_MS;
  while (midnight < end) {
    const opensAt = midnight + ROOM_OPEN_OFFSET_MS;
    for (let index = 0; index < ROOM_SLOT_COUNT; index++) {
      const slotStart = opensAt + index * ROOM_SLOT_DURATION_MS;
      totals[index] += Math.max(0, Math.min(end, slotStart + ROOM_SLOT_DURATION_MS) - Math.max(start, slotStart));
    }
    midnight += MILLISECONDS_PER_DAY;
  }
}

function clockTime(offsetMs: number) {
  const hour = String(Math.floor(offsetMs / MILLISECONDS_PER_HOUR)).padStart(2, '0');
  const minute = String(Math.floor(offsetMs % MILLISECONDS_PER_HOUR / MILLISECONDS_PER_MINUTE)).padStart(2, '0');
  return `${hour}:${minute}`;
}

export function slotLabel(index: number) {
  const start = ROOM_OPEN_OFFSET_MS + index * ROOM_SLOT_DURATION_MS;
  return `${clockTime(start)}-${clockTime(start + ROOM_SLOT_DURATION_MS)}`;
}
