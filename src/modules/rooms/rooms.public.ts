import { ApiError } from '../../common/api-error.ts';
import type { Transaction } from '../../database/transaction.ts';
import {
  DEFAULT_ROUNDING_MINUTES,
  type StudyRoomStatusValue,
} from './rooms.constants.ts';
import {
  findRoundingSettingValues,
  findStudyRoomById,
  lockStudyRooms,
} from './rooms.repository.ts';
import { parseRoundingMinutesSetting } from './rooms.schema.ts';

export type RoomContext = {
  id: number;
  code: string;
  name: string;
  capacity: number;
  hourlyRate: number;
  minimumDurationMinutes: number;
  status: StudyRoomStatusValue;
  deletedAt: Date | null;
};

export type EffectiveRoomPricing = {
  hourlyRate: number;
  minimumDurationMinutes: number;
  roundingMinutes: number;
};

/** Locks requested study rooms in ascending, deduplicated ID order inside the caller transaction. */
export function lockRooms(
  tx: Transaction,
  ids: readonly number[],
): Promise<void> {
  return lockStudyRooms(tx, ids);
}

/** Locks one room and returns its context, rejecting missing or soft-deleted rooms with 404 ROOM_NOT_FOUND. */
export async function lockRoomContext(
  tx: Transaction,
  roomId: number,
): Promise<RoomContext> {
  await lockStudyRooms(tx, [roomId]);
  const room = await findStudyRoomById(tx, roomId);
  if (!room || room.deletedAt !== null) {
    throw new ApiError(404, 'ROOM_NOT_FOUND');
  }
  return {
    id: room.id,
    code: room.code,
    name: room.name,
    capacity: room.capacity,
    hourlyRate: room.hourlyRate,
    minimumDurationMinutes: room.minimumDurationMinutes,
    status: room.status,
    deletedAt: room.deletedAt,
  };
}

/** Rejects deleted rooms with 404 ROOM_NOT_FOUND and maintenance rooms with 422 ROOM_UNAVAILABLE. */
export function assertRoomServiceable(
  room: Pick<RoomContext, 'status' | 'deletedAt'>,
): void {
  if (room.deletedAt !== null) {
    throw new ApiError(404, 'ROOM_NOT_FOUND');
  }
  if (room.status !== 'ACTIVE') {
    throw new ApiError(422, 'ROOM_UNAVAILABLE');
  }
}

/** Rejects guest counts above room capacity with 409 ROOM_CAPACITY_EXCEEDED. */
export function assertRoomCapacity(
  room: Pick<RoomContext, 'capacity'>,
  guestCount: number,
): void {
  if (guestCount > room.capacity) {
    throw new ApiError(409, 'ROOM_CAPACITY_EXCEEDED');
  }
}

/** Resolves effective rounding minutes from per-room override, global setting, or 15-minute default. */
export function resolveEffectiveRoundingMinutes(values: {
  globalValue: string | null;
  roomValue: string | null;
}): number {
  if (values.roomValue !== null) {
    return parseRoundingMinutesSetting(values.roomValue);
  }
  if (values.globalValue !== null) {
    return parseRoundingMinutesSetting(values.globalValue);
  }
  return DEFAULT_ROUNDING_MINUTES;
}

/** Reads the room's effective pricing snapshot inside the caller transaction without writing or reading rentals. */
export async function readEffectiveRoomPricing(
  tx: Transaction,
  roomId: number,
): Promise<EffectiveRoomPricing> {
  const room = await findStudyRoomById(tx, roomId);
  if (!room || room.deletedAt !== null) {
    throw new ApiError(404, 'ROOM_NOT_FOUND');
  }
  const settingValues = await findRoundingSettingValues(tx, room.id);
  const roundingMinutes = resolveEffectiveRoundingMinutes(settingValues);
  return {
    hourlyRate: room.hourlyRate,
    minimumDurationMinutes: room.minimumDurationMinutes,
    roundingMinutes,
  };
}
