export {
  MAX_SIGNED_INT as MAX_ROOM_ID,
  MAX_UNSIGNED_INT as MAX_HOURLY_RATE,
  MAX_UNSIGNED_SMALLINT as MAX_DURATION_MINUTES,
} from '../../common/constants/database-limits.constants.ts';

export const STUDY_ROOM_ENTITY_TYPE = 'study_rooms';
export const ROOMS_MANAGE_PERMISSION = 'rooms.manage';

/**
 * Availability reads serve room configuration and sales staff: the assisted-booking screen
 * needs the same calendar as the anonymous lookup plus representative occupant contacts.
 */
export const ROOM_AVAILABILITY_PERMISSIONS = [
  ROOMS_MANAGE_PERMISSION,
  'sales.manage',
] as const;

export const ROOM_STATUSES = ['ACTIVE', 'MAINTENANCE'] as const;
export type StudyRoomStatusValue = (typeof ROOM_STATUSES)[number];

export const ROOM_SORTS = [
  'id.asc',
  'code.asc',
  'code.desc',
  'name.asc',
  'name.desc',
  'hourlyRate.asc',
  'hourlyRate.desc',
] as const;
export type StudyRoomSort = (typeof ROOM_SORTS)[number];
export const DEFAULT_ROOM_SORT: StudyRoomSort = 'id.asc';

export const ROOM_AVAILABILITY_SORTS = [
  'code.asc',
  'code.desc',
  'capacity.asc',
  'capacity.desc',
  'hourlyRate.asc',
  'hourlyRate.desc',
] as const;
export type RoomAvailabilitySort = (typeof ROOM_AVAILABILITY_SORTS)[number];
export const DEFAULT_ROOM_AVAILABILITY_SORT: RoomAvailabilitySort = 'code.asc';

/**
 * Whether an occupying stay is still held for its guest or already sitting in the room.
 * Staff calendars show it so the counter can tell an expected arrival from an active stay.
 */
export const ROOM_BUSY_INTERVAL_STATUSES = ['HELD', 'IN_USE'] as const;
export type RoomBusyIntervalStatus = (typeof ROOM_BUSY_INTERVAL_STATUSES)[number];

/** Counter-readable stay reference, for example `DP007` for booking 7. */
export const BOOKING_CODE_PREFIX = 'DP';
export const BOOKING_CODE_MIN_DIGITS = 3;
export const BOOKING_CODE_PATTERN = /^DP\d{3,}$/;

export function bookingCodeFor(bookingId: number): string {
  return BOOKING_CODE_PREFIX + String(bookingId).padStart(BOOKING_CODE_MIN_DIGITS, '0');
}

export const ROOM_AVAILABILITY_TIME_ZONE = 'Asia/Ho_Chi_Minh';
export const ROOM_AVAILABILITY_ADVISORY_NOTE =
  'Availability is advisory: a study room is confirmed only when the booking is created.';
export const ROOM_AVAILABILITY_EMPTY_MESSAGE =
  'No study rooms match these filters. Change the date, guest count, amenities, window, or sort and try again.';

export const MAX_ROOM_CODE_LENGTH = 10;
export const MAX_ROOM_NAME_LENGTH = 50;
export const MAX_ROOM_AMENITIES_LENGTH = 200;
export const MAX_AMENITY_FILTER_TERMS = 10;
export const MAX_AMENITY_FILTER_TERM_LENGTH = 50;
export const MIN_ROOM_CAPACITY = 1;
export const MAX_ROOM_CAPACITY = 255;
export const MIN_HOURLY_RATE = 0;
export const MIN_DURATION_MINUTES = 1;
export const DEFAULT_ROUNDING_MINUTES = 15;

export const GLOBAL_ROUNDING_SETTING_KEY = 'rooms.rounding_minutes';
export const roomRoundingSettingKey = (roomId: number) =>
  `rooms.${roomId}.rounding_minutes`;
