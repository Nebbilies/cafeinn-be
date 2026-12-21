import { Prisma } from '../../generated/prisma/client.ts';
import type { Transaction } from '../../database/transaction.ts';
import { pageOffset, pageResult } from '../../common/pagination.ts';
import { escapeLike } from '../../common/utils/escape-like.ts';
import {
  type BookingHoldClock,
  holdCutoff,
  readBookingPolicy,
} from '../bookings/bookings.public.ts';
import {
  GLOBAL_ROUNDING_SETTING_KEY,
  roomRoundingSettingKey,
  type RoomAvailabilitySort,
  type RoomBusyIntervalStatus,
  type StudyRoomSort,
  type StudyRoomStatusValue,
} from './rooms.constants.ts';
import { overlaps, type TimeWindow } from '../../common/utils/time-interval.ts';
import { nextHalfHourBoundary } from './rooms-calendar.ts';
import type {
  CreateStudyRoomInput,
  PatchStudyRoomInput,
  RoomListQuery,
} from './rooms.schema.ts';

const studyRoomSelect = {
  id: true,
  code: true,
  name: true,
  capacity: true,
  hourlyRate: true,
  minimumDurationMinutes: true,
  amenities: true,
  status: true,
  createdAt: true,
  updatedAt: true,
  deletedAt: true,
} as const;

export type StudyRoomRecord = Prisma.StudyRoomGetPayload<{
  select: typeof studyRoomSelect;
}>;

export type StudyRoomDto = {
  id: number;
  code: string;
  name: string;
  capacity: number;
  hourlyRate: number;
  minimumDurationMinutes: number;
  amenities: string | null;
  status: StudyRoomStatusValue;
  createdAt: string;
  updatedAt: string;
};

export function studyRoomDto(row: StudyRoomRecord): StudyRoomDto {
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    capacity: row.capacity,
    hourlyRate: row.hourlyRate,
    minimumDurationMinutes: row.minimumDurationMinutes,
    amenities: row.amenities,
    status: row.status,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export function studyRoomAuditState(row: StudyRoomRecord) {
  return {
    code: row.code,
    name: row.name,
    capacity: row.capacity,
    hourlyRate: row.hourlyRate,
    minimumDurationMinutes: row.minimumDurationMinutes,
    amenities: row.amenities,
    status: row.status,
  };
}

export function buildStudyRoomWhere(
  query: Pick<RoomListQuery, 'search' | 'status'>,
): Prisma.StudyRoomWhereInput {
  const where: Prisma.StudyRoomWhereInput = { deletedAt: null };
  if (query.status) where.status = query.status;
  if (query.search) {
    const escaped = escapeLike(query.search);
    where.OR = [
      { code: { contains: escaped } },
      { name: { contains: escaped } },
    ];
  }
  return where;
}

export function studyRoomOrderBy(
  sort: StudyRoomSort,
): Prisma.StudyRoomOrderByWithRelationInput[] {
  switch (sort) {
    case 'code.asc':
      return [{ code: 'asc' }, { id: 'asc' }];
    case 'code.desc':
      return [{ code: 'desc' }, { id: 'asc' }];
    case 'name.asc':
      return [{ name: 'asc' }, { id: 'asc' }];
    case 'name.desc':
      return [{ name: 'desc' }, { id: 'asc' }];
    case 'hourlyRate.asc':
      return [{ hourlyRate: 'asc' }, { id: 'asc' }];
    case 'hourlyRate.desc':
      return [{ hourlyRate: 'desc' }, { id: 'asc' }];
    default:
      return [{ id: 'asc' }];
  }
}

export async function lockStudyRooms(
  tx: Transaction,
  ids: readonly number[],
): Promise<void> {
  const unique = [...new Set(ids)].sort((left, right) => left - right);
  if (unique.length === 0) return;
  await tx.$queryRaw`
    SELECT id FROM study_rooms
    WHERE id IN (${Prisma.join(unique)})
    ORDER BY id FOR UPDATE
  `;
}

export async function listStudyRoomsPage(
  tx: Transaction,
  query: RoomListQuery,
) {
  const where = buildStudyRoomWhere(query);
  const totalItems = await tx.studyRoom.count({ where });
  const skip = pageOffset(query);
  const rows =
    skip < totalItems
      ? await tx.studyRoom.findMany({
          where,
          orderBy: studyRoomOrderBy(query.sort),
          skip,
          take: query.pageSize,
          select: studyRoomSelect,
        })
      : [];
  return pageResult(rows.map(studyRoomDto), query, totalItems);
}

export function findStudyRoomById(
  tx: Transaction,
  id: number,
): Promise<StudyRoomRecord | null> {
  return tx.studyRoom.findUnique({
    where: { id },
    select: studyRoomSelect,
  });
}

export function findLiveStudyRoom(
  tx: Transaction,
  id: number,
): Promise<StudyRoomRecord | null> {
  return tx.studyRoom.findFirst({
    where: { id, deletedAt: null },
    select: studyRoomSelect,
  });
}

/**
 * Lists live ACTIVE rooms that seat the requested party, in stable code order.
 * `roomId` narrows to one room; `roomIds` narrows to a batch of rooms; `amenities` keeps only
 * rooms whose stored amenities contain every term.
 */
export function listServiceableStudyRooms(
  tx: Transaction,
  filter: {
    guestCount: number;
    amenities?: readonly string[];
    roomId?: number;
    roomIds?: readonly number[];
  },
): Promise<StudyRoomRecord[]> {
  let idFilter: Prisma.StudyRoomWhereInput = {};
  if (filter.roomId !== undefined) idFilter = { id: filter.roomId };
  else if (filter.roomIds !== undefined) {
    idFilter = { id: { in: [...filter.roomIds] } };
  }
  return tx.studyRoom.findMany({
    where: serviceableStudyRoomWhere(filter.guestCount, {
      ...idFilter,
      ...amenitiesFilterWhere(filter.amenities),
    }),
    orderBy: [{ code: 'asc' }, { id: 'asc' }],
    select: studyRoomSelect,
  });
}

/**
 * Every requested amenity term must appear in the stored free text. Rooms without amenities
 * never match, and an empty or absent term list filters nothing. Matching is case-insensitive
 * through the database collation.
 */
export function amenitiesFilterWhere(
  terms: readonly string[] | undefined,
): Prisma.StudyRoomWhereInput {
  if (terms === undefined || terms.length === 0) return {};
  return {
    AND: terms.map((term) => ({ amenities: { contains: escapeLike(term) } })),
  };
}

/** Serviceable study rooms: live, ACTIVE, and able to seat the requested party. */
export function serviceableStudyRoomWhere(
  guestCount: number,
  extra: Prisma.StudyRoomWhereInput = {},
): Prisma.StudyRoomWhereInput {
  return {
    deletedAt: null,
    status: 'ACTIVE',
    capacity: { gte: guestCount },
    ...extra,
  };
}

export type ServiceableRoomPageQuery = {
  guestCount: number;
  /** Keeps only rooms whose stored amenities contain every term. */
  amenities?: readonly string[];
  sort: RoomAvailabilitySort;
  page: number;
  pageSize: number;
  /** Rooms already known to conflict with the requested window, excluded before counting. */
  excludeRoomIds?: readonly number[];
};

export function serviceableRoomOrderBy(
  sort: RoomAvailabilitySort,
): Prisma.StudyRoomOrderByWithRelationInput[] {
  switch (sort) {
    case 'code.asc':
      return [{ code: 'asc' }, { id: 'asc' }];
    case 'code.desc':
      return [{ code: 'desc' }, { id: 'asc' }];
    case 'capacity.asc':
      return [{ capacity: 'asc' }, { id: 'asc' }];
    case 'capacity.desc':
      return [{ capacity: 'desc' }, { id: 'asc' }];
    case 'hourlyRate.asc':
      return [{ hourlyRate: 'asc' }, { id: 'asc' }];
    default:
      return [{ hourlyRate: 'desc' }, { id: 'asc' }];
  }
}

/** Counts and pages serviceable rooms with the same filters, for one shared snapshot. */
export async function listServiceableStudyRoomPage(
  tx: Transaction,
  query: ServiceableRoomPageQuery,
): Promise<{ rows: StudyRoomRecord[]; totalItems: number }> {
  const excluded = query.excludeRoomIds ?? [];
  const where = serviceableStudyRoomWhere(query.guestCount, {
    ...(excluded.length === 0 ? {} : { id: { notIn: [...excluded] } }),
    ...amenitiesFilterWhere(query.amenities),
  });
  const totalItems = await tx.studyRoom.count({ where });
  const skip = pageOffset(query);
  const rows =
    skip < totalItems
      ? await tx.studyRoom.findMany({
          where,
          orderBy: serviceableRoomOrderBy(query.sort),
          skip,
          take: query.pageSize,
          select: studyRoomSelect,
        })
      : [];
  return { rows, totalItems };
}

export function findStudyRoomByCode(
  tx: Transaction,
  code: string,
): Promise<{ id: number } | null> {
  return tx.studyRoom.findUnique({
    where: { code },
    select: { id: true },
  });
}

/** Persisted amenities: trimmed free text; a null or empty value stores no amenities. */
function studyRoomAmenitiesValue(
  value: string | null | undefined,
): string | null {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? null : trimmed;
}

function studyRoomUpdateData(input: PatchStudyRoomInput) {
  const { amenities, ...rest } = input;
  if (amenities === undefined) return rest;
  return { ...rest, amenities: studyRoomAmenitiesValue(amenities) };
}

export function createStudyRoomRecord(
  tx: Transaction,
  input: CreateStudyRoomInput,
): Promise<StudyRoomRecord> {
  return tx.studyRoom.create({
    data: { ...input, amenities: studyRoomAmenitiesValue(input.amenities) },
    select: studyRoomSelect,
  });
}

export function updateStudyRoomRecord(
  tx: Transaction,
  id: number,
  input: PatchStudyRoomInput,
): Promise<StudyRoomRecord> {
  return tx.studyRoom.update({
    where: { id },
    data: studyRoomUpdateData(input),
    select: studyRoomSelect,
  });
}

export function updateStudyRoomStatusRecord(
  tx: Transaction,
  id: number,
  status: StudyRoomStatusValue,
): Promise<StudyRoomRecord> {
  return tx.studyRoom.update({
    where: { id },
    data: { status },
    select: studyRoomSelect,
  });
}

export function softDeleteStudyRoomRecord(
  tx: Transaction,
  id: number,
  deletedAt: Date,
): Promise<StudyRoomRecord> {
  return tx.studyRoom.update({
    where: { id },
    data: { status: 'MAINTENANCE', deletedAt },
    select: studyRoomSelect,
  });
}

const ABSENT_ROUNDING_SETTING_VALUES = { globalValue: null, roomValue: null };

/** The global and per-room rounding policy values of one room, inside the caller transaction. */
export async function findRoundingSettingValues(
  tx: Transaction,
  roomId: number,
): Promise<{ globalValue: string | null; roomValue: string | null }> {
  const values = await listRoomRoundingSettingValues(tx, [roomId]);
  return values.get(roomId) ?? ABSENT_ROUNDING_SETTING_VALUES;
}

/**
 * Reads the global and per-room rounding policy values of several rooms in one query.
 * Every requested room appears in the result, with `null` for absent settings.
 */
export async function listRoomRoundingSettingValues(
  tx: Transaction,
  roomIds: readonly number[],
): Promise<
  Map<number, { globalValue: string | null; roomValue: string | null }>
> {
  const ids = [...new Set(roomIds)];
  const values = new Map<
    number,
    { globalValue: string | null; roomValue: string | null }
  >();
  if (ids.length === 0) return values;

  const roomIdByKey = new Map(
    ids.map((id) => [roomRoundingSettingKey(id), id]),
  );
  const rows = await tx.systemSetting.findMany({
    where: {
      key: { in: [GLOBAL_ROUNDING_SETTING_KEY, ...roomIdByKey.keys()] },
    },
    select: { key: true, value: true },
  });

  let globalValue: string | null = null;
  const roomValues = new Map<number, string>();
  for (const row of rows) {
    const roomId = roomIdByKey.get(row.key);
    if (roomId !== undefined) roomValues.set(roomId, row.value);
    else if (row.key === GLOBAL_ROUNDING_SETTING_KEY) globalValue = row.value;
  }
  for (const id of ids) {
    values.set(id, { globalValue, roomValue: roomValues.get(id) ?? null });
  }
  return values;
}

export async function hasFutureRoomBooking(
  tx: Transaction,
  roomId: number,
  now: Date,
): Promise<boolean> {
  const row = await tx.roomBooking.findFirst({
    where: {
      roomId,
      status: { in: ['HELD', 'CHECKED_IN'] },
      expectedCheckoutAt: { gt: now },
    },
    select: { id: true },
  });
  return row !== null;
}

export async function hasActiveRoomRental(
  tx: Transaction,
  roomId: number,
): Promise<boolean> {
  const row = await tx.roomRental.findFirst({
    where: { roomId, checkedOutAt: null },
    select: { id: true },
  });
  return row !== null;
}

export async function hasUnreadyRoomRental(
  tx: Transaction,
  roomId: number,
): Promise<boolean> {
  const row = await tx.roomRental.findFirst({
    where: { roomId, checkedOutAt: { not: null }, readyConfirmedAt: null },
    select: { id: true },
  });
  return row !== null;
}

export async function hasOutstandingRoomRentalCharge(
  tx: Transaction,
  roomId: number,
): Promise<boolean> {
  const row = await tx.roomRental.findFirst({
    where: {
      roomId,
      checkedOutAt: { not: null },
      OR: [
        { roomChargeOrder: { is: { status: 'OPEN' } } },
        { amount: { not: null }, roomChargeOrderId: null },
      ],
    },
    select: { id: true },
  });
  return row !== null;
}

export async function hasRoomRentalHistory(
  tx: Transaction,
  roomId: number,
): Promise<boolean> {
  const row = await tx.roomRental.findFirst({
    where: { roomId },
    select: { id: true },
  });
  return row !== null;
}

export type ActiveRentalImpactRow = {
  id: number;
  contactName: string;
  guestCount: number;
  checkedInAt: Date;
  expectedCheckoutAt: Date;
};

export async function listActiveRoomRentals(
  tx: Transaction,
  roomId: number,
): Promise<ActiveRentalImpactRow[]> {
  const rows = await tx.roomRental.findMany({
    where: {
      roomId,
      checkedOutAt: null,
    },
    orderBy: [{ checkedInAt: 'asc' }, { id: 'asc' }],
    select: {
      id: true,
      contactName: true,
      guestCount: true,
      checkedInAt: true,
      expectedCheckoutAt: true,
      roomBooking: { select: { contactName: true } },
    },
  });
  return rows.map((row) => ({
    id: row.id,
    contactName: row.contactName ?? row.roomBooking?.contactName ?? '',
    guestCount: row.guestCount,
    checkedInAt: row.checkedInAt,
    expectedCheckoutAt: row.expectedCheckoutAt,
  }));
}

export async function hasUnclosedCheckedInBooking(
  tx: Transaction,
  roomId: number,
): Promise<boolean> {
  const row = await tx.roomBooking.findFirst({
    where: {
      roomId,
      status: 'CHECKED_IN',
      roomRentals: { none: { checkedOutAt: { not: null } } },
    },
    select: { id: true },
  });
  return row !== null;
}

/** One effective busy interval of a room, before contact redaction. */
export type RoomBusyIntervalRow = {
  kind: 'BOOKING' | 'RENTAL';
  status: RoomBusyIntervalStatus;
  roomId: number;
  bookingId: number | null;
  rentalId: number | null;
  startsAt: Date;
  endsAt: Date;
  contactName: string | null;
  phone: string | null;
};

function overlapsWindow(
  row: { startsAt: Date; endsAt: Date },
  interval: TimeWindow,
): boolean {
  return overlaps(row, { startsAt: interval.start, endsAt: interval.end });
}

function toRentalBusyIntervalRow(
  rental: {
    id: number;
    roomId: number;
    roomBookingId: number | null;
    contactName: string | null;
    phone: string | null;
    checkedInAt: Date;
    expectedCheckoutAt: Date;
    checkedOutAt: Date | null;
    roomBooking: { contactName: string; phone: string } | null;
  },
  now: Date,
  currentCellEnd: Date,
): RoomBusyIntervalRow {
  if (rental.checkedOutAt === null) {
    // An overrunning active rental stays busy through `now` without blocking later slots.
    // Math.max coerces Date operands to numbers and returns a number, so the ternary keeps the Date type.
    const endsAt = rental.expectedCheckoutAt > now ? rental.expectedCheckoutAt : now; // NOSONAR
    return {
      kind: 'RENTAL',
      status: 'IN_USE',
      roomId: rental.roomId,
      bookingId: rental.roomBookingId,
      rentalId: rental.id,
      startsAt: rental.checkedInAt,
      endsAt,
      contactName: rental.contactName ?? rental.roomBooking?.contactName ?? null,
      phone: rental.phone ?? rental.roomBooking?.phone ?? null,
    };
  }
  // A checked-out unready rental holds through at least the end of the current 30-minute cell.
  // Math.max coerces Date operands to numbers and returns a number, so the ternary keeps the Date type.
  const endsAt = rental.checkedOutAt > currentCellEnd ? rental.checkedOutAt : currentCellEnd; // NOSONAR
  return {
    kind: 'RENTAL',
    status: 'AWAITING_READY',
    roomId: rental.roomId,
    bookingId: rental.roomBookingId,
    rentalId: rental.id,
    startsAt: rental.checkedInAt,
    endsAt,
    contactName: rental.contactName ?? rental.roomBooking?.contactName ?? null,
    phone: rental.phone ?? rental.roomBooking?.phone ?? null,
  };
}

/**
 * Reads the effective busy intervals intersecting `[interval.start, interval.end)` for the
 * requested rooms: HELD bookings still inside their hold grace, CHECKED_IN bookings that never
 * opened a rental, active rentals (`IN_USE`), and checked-out unready rentals (`AWAITING_READY`).
 * A CHECKED_IN booking with a rental is represented by that rental alone, so its stay blocks once
 * instead of twice. Adjacent intervals do not intersect, and cancelled, no-show, expired-hold, and
 * ready-confirmed (`COMPLETED`) stays do not block.
 */
export async function listRoomBusyIntervalRows(
  tx: Transaction,
  roomIds: readonly number[],
  interval: TimeWindow,
  now: Date,
  holdGraceMinutes?: number,
): Promise<RoomBusyIntervalRow[]> {
  const ids = [...new Set(roomIds)];
  if (ids.length === 0) return [];

  const grace = holdGraceMinutes ?? (await readBookingPolicy(tx)).holdGraceMinutes;
  const bookings = await tx.roomBooking.findMany({
    where: {
      roomId: { in: ids },
      expectedCheckinAt: { lt: interval.end },
      expectedCheckoutAt: { gt: interval.start },
      OR: [
        {
          status: 'HELD',
          expectedCheckinAt: { gt: holdCutoff(now, grace) },
        },
        { status: 'CHECKED_IN', roomRentals: { none: {} } },
      ],
    },
    select: {
      id: true,
      roomId: true,
      status: true,
      contactName: true,
      phone: true,
      expectedCheckinAt: true,
      expectedCheckoutAt: true,
    },
  });

  const rentals = await tx.roomRental.findMany({
    where: {
      roomId: { in: ids },
      readyConfirmedAt: null,
      checkedInAt: { lt: interval.end },
    },
    select: {
      id: true,
      roomId: true,
      roomBookingId: true,
      contactName: true,
      phone: true,
      checkedInAt: true,
      expectedCheckoutAt: true,
      checkedOutAt: true,
      roomBooking: { select: { contactName: true, phone: true } },
    },
  });

  const currentCellEnd = nextHalfHourBoundary(now);
  const rows: RoomBusyIntervalRow[] = [
    ...bookings.map((booking) => ({
      kind: 'BOOKING' as const,
      // A hold is not in the room yet; a checked-in booking without a rental already occupies it.
      status:
        booking.status === 'HELD' ? ('HELD' as const) : ('IN_USE' as const),
      roomId: booking.roomId,
      bookingId: booking.id,
      rentalId: null,
      startsAt: booking.expectedCheckinAt,
      endsAt: booking.expectedCheckoutAt,
      contactName: booking.contactName,
      phone: booking.phone,
    })),
    ...rentals.map((rental) => toRentalBusyIntervalRow(rental, now, currentCellEnd)),
  ];
  return rows
    .filter((row) => overlapsWindow(row, interval))
    .sort(
      (left, right) =>
        left.startsAt.getTime() - right.startsAt.getTime() ||
        left.endsAt.getTime() - right.endsAt.getTime() ||
        left.kind.localeCompare(right.kind) ||
        (left.bookingId ?? left.rentalId ?? 0) -
          (right.bookingId ?? right.rentalId ?? 0),
    );
}

/** Room IDs with any effective busy interval intersecting `[interval.start, interval.end)`. */
export async function listConflictingRoomIds(
  tx: Transaction,
  roomIds: readonly number[],
  interval: TimeWindow,
  now: Date,
): Promise<number[]> {
  const rows = await listRoomBusyIntervalRows(tx, roomIds, interval, now);
  return [...new Set(rows.map((row) => row.roomId))];
}

/**
 * Half-open conflict check `[interval.start, interval.end)` for transfer targets.
 * Adjacent intervals do not overlap, the transferred booking itself is not a conflict, and
 * CHECKED_IN bookings whose rental already checked out do not block.
 *
 * An open rental blocks regardless of its expected checkout: the calendar clips an overrunning
 * rental at the reference instant, so a forecasted end cannot clear a committed transfer.
 */
export async function hasHalfOpenTargetConflict(
  tx: Transaction,
  targetRoomId: number,
  interval: TimeWindow,
  excludeBookingId: number,
  clock: BookingHoldClock,
): Promise<boolean> {
  const openRental = await tx.roomRental.findFirst({
    where: {
      roomId: targetRoomId,
      checkedOutAt: null,
      checkedInAt: { lt: interval.end },
    },
    select: { id: true },
  });
  if (openRental !== null) return true;

  const rows = await listRoomBusyIntervalRows(
    tx,
    [targetRoomId],
    interval,
    clock.now,
    clock.holdGraceMinutes,
  );
  return rows.some(
    (row) => row.kind === 'RENTAL' || row.bookingId !== excludeBookingId,
  );
}
