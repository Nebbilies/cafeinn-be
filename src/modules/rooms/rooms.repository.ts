import { Prisma } from '../../generated/prisma/client.ts';
import type { Transaction } from '../../database/transaction.ts';
import { pageOffset, pageResult } from '../../common/pagination.ts';
import { escapeLike } from '../../common/utils/escape-like.ts';
import {
  GLOBAL_ROUNDING_SETTING_KEY,
  roomRoundingSettingKey,
  type StudyRoomSort,
  type StudyRoomStatusValue,
} from './rooms.constants.ts';
import type { TimeWindow } from '../../common/utils/time-interval.ts';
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

export type ActiveRentalImpactRow = {
  id: number;
  contactName: string;
  guestCount: number;
  checkedInAt: Date;
  expectedCheckoutAt: Date;
};

/** Active rentals are open-ended until checkout, so any checked in at or before windowEnd overlaps. */
export async function listOverlappingActiveRentals(
  tx: Transaction,
  roomId: number,
  windowEnd: Date,
): Promise<ActiveRentalImpactRow[]> {
  const rows = await tx.roomRental.findMany({
    where: {
      roomId,
      checkedOutAt: null,
      checkedInAt: { lte: windowEnd },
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
  window: TimeWindow,
): Promise<boolean> {
  const row = await tx.roomBooking.findFirst({
    where: {
      roomId,
      status: 'CHECKED_IN',
      expectedCheckinAt: { lte: window.end },
      expectedCheckoutAt: { gte: window.start },
      roomRentals: { none: { checkedOutAt: { not: null } } },
    },
    select: { id: true },
  });
  return row !== null;
}

/**
 * Half-open conflict check `[interval.start, interval.end)` for transfer targets.
 * Adjacent intervals do not overlap, and CHECKED_IN bookings whose rental already checked out do not block.
 */
export async function hasHalfOpenTargetConflict(
  tx: Transaction,
  targetRoomId: number,
  interval: TimeWindow,
  excludeBookingId: number,
): Promise<boolean> {
  const bookingConflict = await tx.roomBooking.findFirst({
    where: {
      roomId: targetRoomId,
      id: { not: excludeBookingId },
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
    select: { id: true },
  });
  if (bookingConflict) return true;

  const rentalConflict = await tx.roomRental.findFirst({
    where: {
      roomId: targetRoomId,
      checkedOutAt: null,
      checkedInAt: { lt: interval.end },
    },
    select: { id: true },
  });
  return rentalConflict !== null;
}
