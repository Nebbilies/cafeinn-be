import { z } from 'zod';
import { ApiError } from '../../common/api-error.ts';
import { VIETNAM_OFFSET } from '../../common/constants/time.constants.ts';
import { paginationQuery } from '../../common/pagination.ts';
import { calendarDate } from '../../common/schemas/calendar-date.schema.ts';
import { positiveIntId } from '../../common/schemas/positive-int-id.schema.ts';
import { resourceIdValue } from '../../common/schemas/resource-id.schema.ts';
import { vietnamDate } from '../../common/utils/time-interval.ts';
import { maintenanceCancellationReason } from '../bookings/bookings.schema.ts';
import {
  ROOM_CLOSING_MINUTES,
  ROOM_OPENING_MINUTES,
  ROOM_SLOT_TIME_PATTERN,
  roomClockMinutes,
} from './rooms-calendar.ts';
import {
  DEFAULT_ROOM_AVAILABILITY_SORT,
  DEFAULT_ROOM_SORT,
  MAX_AMENITY_FILTER_TERM_LENGTH,
  MAX_AMENITY_FILTER_TERMS,
  MAX_DURATION_MINUTES,
  MAX_HOURLY_RATE,
  MAX_ROOM_AMENITIES_LENGTH,
  MAX_ROOM_CAPACITY,
  MAX_ROOM_CODE_LENGTH,
  MAX_ROOM_NAME_LENGTH,
  MIN_DURATION_MINUTES,
  MIN_HOURLY_RATE,
  MIN_ROOM_CAPACITY,
  ROOM_AVAILABILITY_SORTS,
  ROOM_SORTS,
  ROOM_STATUSES,
} from './rooms.constants.ts';

export { DEFAULT_ROOM_SORT, ROOM_SORTS, ROOM_STATUSES };

export const roomId = positiveIntId.transform(Number);

const studyRoomEditableFields = z.object({
  code: z.string().trim().toUpperCase().min(1).max(MAX_ROOM_CODE_LENGTH),
  name: z.string().trim().min(1).max(MAX_ROOM_NAME_LENGTH),
  capacity: z.int().min(MIN_ROOM_CAPACITY).max(MAX_ROOM_CAPACITY),
  hourlyRate: z.int().min(MIN_HOURLY_RATE).max(MAX_HOURLY_RATE),
  minimumDurationMinutes: z
    .int()
    .min(MIN_DURATION_MINUTES)
    .max(MAX_DURATION_MINUTES),
  amenities: z.string().trim().max(MAX_ROOM_AMENITIES_LENGTH).nullable().optional(),
});

export const createStudyRoom = studyRoomEditableFields
  .extend({
    status: z.enum(ROOM_STATUSES).default('ACTIVE'),
  })
  .strict();

export const patchStudyRoom = studyRoomEditableFields
  .partial()
  .strict()
  .refine((input) => Object.keys(input).length > 0);

export const roomListParameters = {
  search: z.string().trim().max(MAX_ROOM_NAME_LENGTH).optional(),
  status: z.enum(ROOM_STATUSES).optional(),
  sort: z.enum(ROOM_SORTS).default(DEFAULT_ROOM_SORT),
};

export const listRoomsQuery = paginationQuery
  .safeExtend(roomListParameters)
  .strict();

export const maintenanceImpactQuery = z.strictObject({});

const queryInteger = (value: unknown) =>
  typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;

/** Deduplicates terms that match alike, keeping the first spelling the caller supplied. */
function distinctTerms(terms: readonly string[]): string[] {
  const seen = new Set<string>();
  const unique: string[] = [];
  for (const term of terms) {
    const key = term.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    unique.push(term);
  }
  return unique;
}

/**
 * Comma-separated amenity terms: each trimmed and non-empty, at most 10 supplied terms of at
 * most 50 characters. Repeated terms are matched once.
 */
const amenitiesFilter = z
  .string()
  .transform((value) => value.split(',').map((term) => term.trim()))
  .pipe(
    z
      .array(z.string().min(1).max(MAX_AMENITY_FILTER_TERM_LENGTH))
      .min(1)
      .max(MAX_AMENITY_FILTER_TERMS),
  )
  .transform(distinctTerms)
  .optional();

export const roomAvailabilityParameters = {
  date: calendarDate,
  guestCount: z.preprocess(
    queryInteger,
    z.int().min(MIN_ROOM_CAPACITY).max(MAX_ROOM_CAPACITY),
  ),
  startTime: z.string().regex(ROOM_SLOT_TIME_PATTERN).optional(),
  endTime: z.string().regex(ROOM_SLOT_TIME_PATTERN).optional(),
  amenities: amenitiesFilter,
  sort: z
    .enum(ROOM_AVAILABILITY_SORTS)
    .default(DEFAULT_ROOM_AVAILABILITY_SORT),
};

export type RoomAvailabilityQueryOptions = {
  /** Fixes which Asia/Ho_Chi_Minh dates count as past and whether today's window start has passed. */
  now?: Date;
  /** Staff calendars review past days; the anonymous calendar only looks forward. */
  allowPast?: boolean;
};

/**
 * Availability query shared by the anonymous and staff calendars. `now` fixes which
 * Asia/Ho_Chi_Minh dates count as past and whether today's window start has already passed, and
 * `allowPast` drops both past checks for staff review. A window is both times or neither, aligned
 * to half-hours, inside `07:00 <= start < end <= 23:00`, and never starting before `now` today.
 */
export function roomAvailabilityQuery({
  now = new Date(),
  allowPast = false,
}: RoomAvailabilityQueryOptions = {}) {
  const today = vietnamDate(now);
  return paginationQuery
    .safeExtend(roomAvailabilityParameters)
    .strict()
    .refine((query) => allowPast || query.date >= today, {
      path: ['date'],
      message: 'Date must not be earlier than today.',
    })
    .superRefine((query, context) => {
      const { startTime, endTime } = query;
      if (startTime === undefined && endTime === undefined) return;
      if (startTime === undefined || endTime === undefined) {
        context.addIssue({
          code: 'custom',
          path: ['startTime'],
          message: 'startTime and endTime must be supplied together.',
        });
        return;
      }
      const start = roomClockMinutes(startTime);
      const end = roomClockMinutes(endTime);
      if (
        start === null ||
        end === null ||
        start < ROOM_OPENING_MINUTES ||
        end > ROOM_CLOSING_MINUTES ||
        start >= end
      ) {
        context.addIssue({
          code: 'custom',
          path: ['startTime'],
          message: 'Window must satisfy 07:00 <= startTime < endTime <= 23:00.',
        });
        return;
      }
      if (allowPast) return;
      if (
        query.date === today &&
        new Date(`${query.date}T${startTime}:00${VIETNAM_OFFSET}`) < now
      ) {
        context.addIssue({
          code: 'custom',
          path: ['startTime'],
          message: 'Window start time has already passed today.',
        });
      }
    });
}

const transferResolution = z
  .object({
    bookingId: resourceIdValue,
    action: z.literal('TRANSFER'),
    targetRoomId: resourceIdValue,
  })
  .strict();

const cancelResolution = z
  .object({
    bookingId: resourceIdValue,
    action: z.literal('CANCEL'),
    reason: maintenanceCancellationReason,
  })
  .strict();

export const maintenanceResolution = z.discriminatedUnion('action', [
  transferResolution,
  cancelResolution,
]);

export const enterMaintenanceBody = z
  .object({
    resolutions: z.array(maintenanceResolution),
  })
  .strict()
  .refine((input) => {
    const seen = new Set<number>();
    for (const item of input.resolutions) {
      if (seen.has(item.bookingId)) return false;
      seen.add(item.bookingId);
    }
    return true;
  });

const POSITIVE_UINT16_PATTERN = /^[1-9]\d{0,4}$/;

/** Parses a stored rounding-minutes policy value; invalid values fail loudly with 500 ROOM_POLICY_INVALID. */
export function parseRoundingMinutesSetting(raw: string): number {
  const trimmed = raw.trim();
  if (!POSITIVE_UINT16_PATTERN.test(trimmed)) {
    throw new ApiError(500, 'ROOM_POLICY_INVALID');
  }
  const value = Number(trimmed);
  if (value < MIN_DURATION_MINUTES || value > MAX_DURATION_MINUTES) {
    throw new ApiError(500, 'ROOM_POLICY_INVALID');
  }
  return value;
}

export type CreateStudyRoomInput = z.infer<typeof createStudyRoom>;
export type PatchStudyRoomInput = z.infer<typeof patchStudyRoom>;
export type RoomListQuery = z.infer<typeof listRoomsQuery>;
export type RoomAvailabilityQueryInput = z.infer<
  ReturnType<typeof roomAvailabilityQuery>
>;
export type MaintenanceResolutionInput = z.infer<typeof maintenanceResolution>;
export type EnterMaintenanceInput = z.infer<typeof enterMaintenanceBody>;
