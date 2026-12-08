import { ROOM_SLOT_COUNT } from '../operational-metrics.constants.ts';
import type { MetricPeriod } from '../operational-metrics.schema.ts';
import { assertMetricRowLimit } from './metric-limits.ts';
import { addSlotTime, slotLabel, type RoomInterval } from './room-slots.ts';

type Room = { id: number; name: string; createdAt: Date; deletedAt: Date | null };
type Rental = { roomId: number; checkedInAt: Date; checkedOutAt: Date | null };

export function roomUtilization(rooms: readonly Room[], rentals: readonly Rental[], period: MetricPeriod) {
  const byRoom = new Map<number, Rental[]>();
  for (const rental of rentals) {
    const group = byRoom.get(rental.roomId);
    if (group) group.push(rental);
    else byRoom.set(rental.roomId, [rental]);
  }
  const result: { room: string; slot: string; utilizationRate: number }[] = [];
  // TODO: Read effective opening hours and maintenance intervals when the operating-policy workflow supplies them.
  for (const room of rooms) {
    const start = Math.max(period.start.getTime(), room.createdAt.getTime());
    const end = Math.min(period.end.getTime(), room.deletedAt?.getTime() ?? Infinity);
    if (start >= end) continue;
    const available = Array<number>(ROOM_SLOT_COUNT).fill(0);
    const occupied = Array<number>(ROOM_SLOT_COUNT).fill(0);
    addSlotTime({ start, end }, available);
    let interval: RoomInterval | undefined;
    for (const rental of byRoom.get(room.id) ?? []) {
      const clipped = {
        start: Math.max(start, rental.checkedInAt.getTime()),
        end: Math.min(end, rental.checkedOutAt?.getTime() ?? end),
      };
      if (clipped.start >= clipped.end) continue;
      if (interval && clipped.start <= interval.end) {
        interval.end = Math.max(interval.end, clipped.end);
        continue;
      }
      if (interval) addSlotTime(interval, occupied);
      interval = clipped;
    }
    if (interval) addSlotTime(interval, occupied);
    for (const [index, duration] of available.entries()) {
      if (duration <= 0) continue;
      assertMetricRowLimit(result.length + 1);
      result.push({ room: room.name, slot: slotLabel(index), utilizationRate: occupied[index] / duration });
    }
  }
  return result;
}
