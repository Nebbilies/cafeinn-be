import { ApiError } from '../../common/api-error.ts';
import type { Transaction } from '../../database/transaction.ts';
import type { TimeWindow } from '../../common/utils/time-interval.ts';
import {
  DEFAULT_ROUNDING_MINUTES,
  type RoomBusyIntervalStatus,
  type StudyRoomStatusValue,
} from './rooms.constants.ts';
import {
  findRoundingSettingValues,
  findStudyRoomById,
  hasActiveRoomRental,
  hasUnreadyRoomRental,
  listRoomBusyIntervalRows,
  listServiceableStudyRooms,
  lockStudyRooms,
  type RoomBusyIntervalRow,
} from './rooms.repository.ts';
import { parseRoundingMinutesSetting } from './rooms.schema.ts';

export {
  addVietnamDays,
  estimateRoomPrice,
  nextHalfHourBoundary,
  roomClockMinutes,
  roomWindowInterval,
  ROOM_CLOSING_MINUTES,
  ROOM_DAY_END_TIME,
  ROOM_OPENING_MINUTES,
  ROOM_SLOT_MINUTES,
  ROOM_SLOT_TIME_PATTERN,
  type RoomEstimate,
} from './rooms-calendar.ts';

export { hasActiveRoomRental, hasUnreadyRoomRental };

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
  if (room?.deletedAt !== null) {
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
  if (room?.deletedAt !== null) {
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

export type RoomBusyIntervalKind = 'BOOKING' | 'RENTAL';

/** A room's effective busy interval as exposed to callers that must not see guest contact details. */
export type RoomBusyInterval = {
  kind: RoomBusyIntervalKind;
  startsAt: Date;
  endsAt: Date;
};

/** A room's effective busy interval for staff views, carrying the occupant's representative contact. */
export type RoomBusyIntervalContact = RoomBusyInterval & {
  status: RoomBusyIntervalStatus;
  bookingId?: number;
  rentalId?: number;
  contactName: string | null;
  phone: string | null;
};

/** A serviceable study room with its effective busy intervals inside the queried interval. */
export type RoomAvailability<
  Interval extends RoomBusyInterval = RoomBusyInterval,
> = {
  id: number;
  code: string;
  name: string;
  capacity: number;
  hourlyRate: number;
  minimumDurationMinutes: number;
  amenities: string | null;
  busyIntervals: Interval[];
};

export type RoomAvailabilityQuery = {
  /** Half-open query interval `[start, end)`. */
  interval: TimeWindow;
  guestCount: number;
  /** Keeps only rooms whose stored amenities contain every term. */
  amenities?: readonly string[];
  roomId?: number;
  /** Restricts the lookup to these rooms, for callers that already paged the directory. */
  roomIds?: readonly number[];
  includeContacts?: boolean;
  now?: Date;
};

function toBusyInterval(row: RoomBusyIntervalRow): RoomBusyInterval {
  return { kind: row.kind, startsAt: row.startsAt, endsAt: row.endsAt };
}

function toBusyIntervalContact(
  row: RoomBusyIntervalRow,
): RoomBusyIntervalContact {
  return {
    kind: row.kind,
    status: row.status,
    startsAt: row.startsAt,
    endsAt: row.endsAt,
    ...(row.bookingId === null ? {} : { bookingId: row.bookingId }),
    ...(row.rentalId === null ? {} : { rentalId: row.rentalId }),
    contactName: row.contactName,
    phone: row.phone,
  };
}

/**
 * Lists serviceable study rooms with their effective busy intervals intersecting the query
 * interval, inside the caller transaction and without writing. Guest contact details and stay
 * identifiers appear only when the caller asks for them.
 */
export function findRoomAvailability(
  tx: Transaction,
  input: RoomAvailabilityQuery & { includeContacts: true },
): Promise<RoomAvailability<RoomBusyIntervalContact>[]>;
export function findRoomAvailability(
  tx: Transaction,
  input: RoomAvailabilityQuery,
): Promise<RoomAvailability[]>;
export async function findRoomAvailability(
  tx: Transaction,
  input: RoomAvailabilityQuery,
): Promise<RoomAvailability<RoomBusyInterval | RoomBusyIntervalContact>[]> {
  const rooms = await listServiceableStudyRooms(tx, input);
  if (rooms.length === 0) return [];

  const rows = await listRoomBusyIntervalRows(
    tx,
    rooms.map((room) => room.id),
    input.interval,
    input.now ?? new Date(),
  );
  const rowsByRoom = new Map<number, RoomBusyIntervalRow[]>();
  for (const row of rows) {
    const roomRows = rowsByRoom.get(row.roomId);
    if (roomRows) roomRows.push(row);
    else rowsByRoom.set(row.roomId, [row]);
  }

  const includeContacts = input.includeContacts === true;
  return rooms.map((room) => ({
    id: room.id,
    code: room.code,
    name: room.name,
    capacity: room.capacity,
    hourlyRate: room.hourlyRate,
    minimumDurationMinutes: room.minimumDurationMinutes,
    amenities: room.amenities,
    busyIntervals: (rowsByRoom.get(room.id) ?? []).map((row) =>
      includeContacts ? toBusyIntervalContact(row) : toBusyInterval(row),
    ),
  }));
}

/**
 * Reports whether one room has any effective busy interval intersecting `[interval.start, interval.end)`.
 * The caller locks the room first, so availability and booking writes share this half-open predicate.
 */
export async function hasRoomIntervalConflict(
  tx: Transaction,
  roomId: number,
  interval: TimeWindow,
  now: Date = new Date(),
  holdGraceMinutes?: number,
): Promise<boolean> {
  const rows = await listRoomBusyIntervalRows(tx, [roomId], interval, now, holdGraceMinutes);
  return rows.length > 0;
}
