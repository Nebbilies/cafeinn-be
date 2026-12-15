import { Prisma } from '../../generated/prisma/client.ts';
import type { Transaction } from '../../database/transaction.ts';
import { pageOffset, pageResult } from '../../common/pagination.ts';
import { escapeLike } from '../../common/utils/escape-like.ts';
import {
  GLOBAL_ROUNDING_SETTING_KEY,
  roomRoundingSettingKey,
  type RoomAvailabilitySort,
  type StudyRoomSort,
  type StudyRoomStatusValue,
} from './rooms.constants.ts';
import { overlaps, type TimeWindow } from '../../common/utils/time-interval.ts';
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
 * `roomId` narrows to one room; `roomIds` narrows to a batch of rooms.
 */
export function listServiceableStudyRooms(
  tx: Transaction,
  filter: { guestCount: number; roomId?: number; roomIds?: readonly number[] },
): Promise<StudyRoomRecord[]> {
  let idFilter: Prisma.StudyRoomWhereInput = {};
  if (filter.roomId !== undefined) idFilter = { id: filter.roomId };
  else if (filter.roomIds !== undefined) {
    idFilter = { id: { in: [...filter.roomIds] } };
  }
  return tx.studyRoom.findMany({
    where: serviceableStudyRoomWhere(filter.guestCount, idFilter),
    orderBy: [{ code: 'asc' }, { id: 'asc' }],
    select: studyRoomSelect,
  });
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
  const where = serviceableStudyRoomWhere(
    query.guestCount,
    excluded.length === 0 ? {} : { id: { notIn: [...excluded] } },
  );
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

export function createStudyRoomRecord(
  tx: Transaction,
  input: CreateStudyRoomInput,
): Promise<StudyRoomRecord> {
  return tx.studyRoom.create({
    data: {
      code: input.code,
      name: input.name,
      capacity: input.capacity,
      hourlyRate: input.hourlyRate,
      minimumDurationMinutes: input.minimumDurationMinutes,
      status: input.status,
    },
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
    data: input,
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

export async function findRoundingSettingValues(
  tx: Transaction,
  roomId: number,
): Promise<{ globalValue: string | null; roomValue: string | null }> {
  const roomKey = roomRoundingSettingKey(roomId);
  const rows = await tx.systemSetting.findMany({
    where: { key: { in: [GLOBAL_ROUNDING_SETTING_KEY, roomKey] } },
    select: { key: true, value: true },
  });
  let globalValue: string | null = null;
  let roomValue: string | null = null;
  for (const row of rows) {
    if (row.key === roomKey) roomValue = row.value;
    else if (row.key === GLOBAL_ROUNDING_SETTING_KEY) globalValue = row.value;
  }
  return { globalValue, roomValue };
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
    if (roomId === undefined) globalValue = row.value;
    else roomValues.set(roomId, row.value);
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

/**
 * Reads the effective busy intervals intersecting `[interval.start, interval.end)` for the
 * requested rooms: HELD and unclosed CHECKED_IN bookings, and active rentals. Adjacent
 * intervals do not intersect, and cancelled, no-show, and completed stays do not block.
 */
export async function listRoomBusyIntervalRows(
  tx: Transaction,
  roomIds: readonly number[],
  interval: TimeWindow,
  now: Date,
): Promise<RoomBusyIntervalRow[]> {
  const ids = [...new Set(roomIds)];
  if (ids.length === 0) return [];

  const bookings = await tx.roomBooking.findMany({
    where: {
      roomId: { in: ids },
      expectedCheckinAt: { lt: interval.end },
      expectedCheckoutAt: { gt: interval.start },
      OR: [
        { status: 'HELD' },
        {
          status: 'CHECKED_IN',
          roomRentals: { none: { checkedOutAt: { not: null } } },
        },
      ],
    },
    select: {
      id: true,
      roomId: true,
      contactName: true,
      phone: true,
      expectedCheckinAt: true,
      expectedCheckoutAt: true,
    },
  });

  const rentals = await tx.roomRental.findMany({
    where: {
      roomId: { in: ids },
      checkedOutAt: null,
      checkedInAt: { lt: interval.end },
    },
    select: {
      id: true,
      roomId: true,
      contactName: true,
      phone: true,
      checkedInAt: true,
      expectedCheckoutAt: true,
      roomBooking: { select: { contactName: true, phone: true } },
    },
  });

  const rows: RoomBusyIntervalRow[] = [
    ...bookings.map((booking) => ({
      kind: 'BOOKING' as const,
      roomId: booking.roomId,
      bookingId: booking.id,
      rentalId: null,
      startsAt: booking.expectedCheckinAt,
      endsAt: booking.expectedCheckoutAt,
      contactName: booking.contactName,
      phone: booking.phone,
    })),
    // An overrunning rental stays busy until the reference instant without blocking later slots.
    ...rentals.map((rental) => ({
      kind: 'RENTAL' as const,
      roomId: rental.roomId,
      bookingId: null,
      rentalId: rental.id,
      startsAt: rental.checkedInAt,
      endsAt:
        rental.expectedCheckoutAt > now ? rental.expectedCheckoutAt : now,
      contactName: rental.contactName ?? rental.roomBooking?.contactName ?? null,
      phone: rental.phone ?? rental.roomBooking?.phone ?? null,
    })),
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
 */
export async function hasHalfOpenTargetConflict(
  tx: Transaction,
  targetRoomId: number,
  interval: TimeWindow,
  excludeBookingId: number,
): Promise<boolean> {
  const rows = await listRoomBusyIntervalRows(
    tx,
    [targetRoomId],
    interval,
    new Date(),
  );
  return rows.some(
    (row) => row.kind === 'RENTAL' || row.bookingId !== excludeBookingId,
  );
}
