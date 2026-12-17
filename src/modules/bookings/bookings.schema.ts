import { z } from 'zod';
import { normalizePhone } from '../../common/booking-identity.ts';
import { paginationQuery } from '../../common/pagination.ts';
import { calendarDate } from '../../common/schemas/calendar-date.schema.ts';
import { resourceIdValue } from '../../common/schemas/resource-id.schema.ts';
import { orderedDates } from '../../common/utils/calendar-date.ts';
import {
  MAX_BOOKING_CANCELLATION_REASON_LENGTH,
  MAX_BOOKING_CONTACT_NAME_LENGTH,
  MAX_BOOKING_EMAIL_LENGTH,
  MAX_BOOKING_GUEST_COUNT,
  MAX_BOOKING_PHONE_INPUT_LENGTH,
  MAX_BOOKING_SEARCH_LENGTH,
  ROOM_BOOKING_LIST_SORTS,
  ROOM_BOOKING_STATUSES,
} from './bookings.constants.ts';
import {
  roomClockMinutes,
  roomWindowInterval,
  ROOM_CLOSING_MINUTES,
  ROOM_OPENING_MINUTES,
  ROOM_SLOT_TIME_PATTERN,
} from '../rooms/rooms-calendar.ts';

/** A cancellation reason: required, trimmed, and stored in the matching audit row. */
export const bookingCancellationReason = z
  .string()
  .trim()
  .min(1)
  .max(MAX_BOOKING_CANCELLATION_REASON_LENGTH);

/** A contact phone the shared identity normalisation accepts. The stored value is normalised. */
const bookingPhone = z
  .string()
  .trim()
  .min(1)
  .max(MAX_BOOKING_PHONE_INPUT_LENGTH)
  .refine((value) => normalizePhone(value) !== null, 'Use a valid phone number.');

/** A contact email stored lower-cased and without surrounding spaces; online booking reuses it. */
export const bookingEmail = z
  .string()
  .trim()
  .toLowerCase()
  .pipe(z.email().max(MAX_BOOKING_EMAIL_LENGTH));

const intervalIssue = {
  path: ['startTime'],
  message: 'Interval must satisfy 07:00 <= start < end <= 23:00 on the half-hour grid.',
};

/** MySQL `TIMESTAMP(3)` stores both interval columns, so instants outside this range fail on insert. */
const MIN_MYSQL_TIMESTAMP_MS = Date.parse('1970-01-01T00:00:01.000Z');
const MAX_MYSQL_TIMESTAMP_MS = Date.parse('2038-01-19T03:14:07.999Z');

const timestampRangeIssue = {
  path: ['date'],
  message: 'Interval must fall within the supported MySQL TIMESTAMP(3) range.',
};

/**
 * Staff-assisted booking of a study room for a guest. The representative name and phone are
 * required; email is optional because counter and phone guests often have none. Absolute
 * opening hours keep every stored interval inside the room day; staff may record an interval
 * that already started, for example a guest who is waiting at the counter. Both converted
 * instants must also fit MySQL `TIMESTAMP(3)`, so out-of-range dates fail as 400 INVALID_INPUT
 * instead of a storage error.
 */
export const staffAssistedBooking = z
  .strictObject({
    roomId: resourceIdValue,
    contactName: z.string().trim().min(1).max(MAX_BOOKING_CONTACT_NAME_LENGTH),
    phone: bookingPhone,
    email: bookingEmail.nullable().optional(),
    guestCount: z.int().min(1).max(MAX_BOOKING_GUEST_COUNT),
    date: calendarDate,
    startTime: z.string().regex(ROOM_SLOT_TIME_PATTERN),
    endTime: z.string().regex(ROOM_SLOT_TIME_PATTERN),
  })
  .superRefine((input, context) => {
    const start = roomClockMinutes(input.startTime);
    const end = roomClockMinutes(input.endTime);
    if (
      start === null ||
      end === null ||
      start < ROOM_OPENING_MINUTES ||
      end > ROOM_CLOSING_MINUTES ||
      start >= end
    ) {
      context.addIssue({ code: 'custom', ...intervalIssue });
      return;
    }
    const interval = roomWindowInterval(input.date, input.startTime, input.endTime);
    const startMs = interval.start.getTime();
    const endMs = interval.end.getTime();
    if (
      startMs < MIN_MYSQL_TIMESTAMP_MS ||
      startMs > MAX_MYSQL_TIMESTAMP_MS ||
      endMs < MIN_MYSQL_TIMESTAMP_MS ||
      endMs > MAX_MYSQL_TIMESTAMP_MS
    ) {
      context.addIssue({ code: 'custom', ...timestampRangeIssue });
    }
  });

export type StaffAssistedBookingInput = z.output<typeof staffAssistedBooking>;

/**
 * Staff cancellation body. The reason is mandatory because the decision must be explainable, and
 * it is stored verbatim in the `BOOKING_CANCELLED` audit row.
 */
export const staffBookingCancellation = z.strictObject({
  reason: bookingCancellationReason,
});

export type StaffBookingCancellationInput = z.output<
  typeof staffBookingCancellation
>;

const queryInteger = (value: unknown) =>
  typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value;

/**
 * Staff calendar filters. `roomId` narrows to one room, `status` to one lifecycle state, and
 * `fromDate`/`toDate` keep the bookings whose stay overlaps those Asia/Ho_Chi_Minh opening days.
 * Each date boundary stands alone, so an open-ended range is a valid question.
 */
export const roomBookingListParameters = {
  roomId: z.preprocess(queryInteger, resourceIdValue.optional()),
  status: z.enum(ROOM_BOOKING_STATUSES).optional(),
  fromDate: calendarDate.optional(),
  toDate: calendarDate.optional(),
  search: z.string().trim().max(MAX_BOOKING_SEARCH_LENGTH).optional(),
  sort: z.enum(ROOM_BOOKING_LIST_SORTS).default('start-asc'),
};

/** One-based paged staff calendar query; filters compose before paging. */
export const listStaffBookingsQuery = paginationQuery
  .safeExtend(roomBookingListParameters)
  .strict()
  .refine(orderedDates, {
    path: ['toDate'],
    message: 'toDate must not be earlier than fromDate.',
  });

/** Booking ID of the staff calendar detail path. */
export { resourceId as bookingId } from '../../common/schemas/resource-id.schema.ts';

export type RoomBookingListQuery = z.output<typeof listStaffBookingsQuery>;
