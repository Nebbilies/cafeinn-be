import { z } from 'zod';
import { ApiError } from '../../common/api-error.ts';
import { paginationQuery } from '../../common/pagination.ts';
import { instant } from '../../common/schemas/instant.schema.ts';
import { positiveIntId } from '../../common/schemas/positive-int-id.schema.ts';
import { resourceIdValue } from '../../common/schemas/resource-id.schema.ts';
import { maintenanceCancellationReason } from '../bookings/bookings.schema.ts';
import {
  DEFAULT_ROOM_SORT,
  MAX_DURATION_MINUTES,
  MAX_HOURLY_RATE,
  MAX_ROOM_CAPACITY,
  MAX_ROOM_CODE_LENGTH,
  MAX_ROOM_NAME_LENGTH,
  MIN_DURATION_MINUTES,
  MIN_HOURLY_RATE,
  MIN_ROOM_CAPACITY,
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

export const maintenanceWindowParameters = {
  windowStart: instant,
  windowEnd: instant,
};

function hasValidWindow(input: { windowStart: string; windowEnd: string }) {
  return Date.parse(input.windowStart) < Date.parse(input.windowEnd);
}

export const maintenanceImpactQuery = z
  .object(maintenanceWindowParameters)
  .strict()
  .refine(hasValidWindow);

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
    ...maintenanceWindowParameters,
    resolutions: z.array(maintenanceResolution),
  })
  .strict()
  .refine(hasValidWindow)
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
export type MaintenanceImpactQuery = z.infer<typeof maintenanceImpactQuery>;
export type MaintenanceResolutionInput = z.infer<typeof maintenanceResolution>;
export type EnterMaintenanceInput = z.infer<typeof enterMaintenanceBody>;
