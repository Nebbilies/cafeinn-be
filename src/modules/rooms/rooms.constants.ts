import {
  MAX_SIGNED_INT,
  MAX_UNSIGNED_INT,
  MAX_UNSIGNED_SMALLINT,
} from '../../common/constants/database-limits.constants.ts';

export const STUDY_ROOM_ENTITY_TYPE = 'study_rooms';
export const ROOMS_MANAGE_PERMISSION = 'rooms.manage';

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

export const MAX_ROOM_ID = MAX_SIGNED_INT;
export const MAX_ROOM_CODE_LENGTH = 10;
export const MAX_ROOM_NAME_LENGTH = 50;
export const MIN_ROOM_CAPACITY = 1;
export const MAX_ROOM_CAPACITY = 255;
export const MIN_HOURLY_RATE = 0;
export const MAX_HOURLY_RATE = MAX_UNSIGNED_INT;
export const MIN_DURATION_MINUTES = 1;
export const MAX_DURATION_MINUTES = MAX_UNSIGNED_SMALLINT;
export const DEFAULT_ROUNDING_MINUTES = 15;

export const GLOBAL_ROUNDING_SETTING_KEY = 'rooms.rounding_minutes';
export const roomRoundingSettingKey = (roomId: number) =>
  `rooms.${roomId}.rounding_minutes`;

export type TimeWindow = {
  readonly start: Date;
  readonly end: Date;
};
