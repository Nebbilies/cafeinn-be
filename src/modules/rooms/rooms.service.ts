import { Prisma } from '../../generated/prisma/client.ts';
import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import { pageResult } from '../../common/pagination.ts';
import { type Transaction, transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import {
  cancelHeldBookingForMaintenance,
  type HeldBookingMaintenanceSummary,
  listUnexpiredHeldBookings,
  lockBookings,
  transferHeldBookingForMaintenance,
} from '../bookings/bookings.public.ts';
import {
  ROOM_AVAILABILITY_ADVISORY_NOTE,
  ROOM_AVAILABILITY_EMPTY_MESSAGE,
  ROOM_AVAILABILITY_TIME_ZONE,
  ROOMS_MANAGE_PERMISSION,
  STUDY_ROOM_ENTITY_TYPE,
} from './rooms.constants.ts';
import {
  buildRoomDaySlots,
  roomDayInterval,
  type RoomSlot,
} from './rooms-calendar.ts';
import {
  type MaintenanceNotificationItem,
  notifyMaintenanceCustomers,
} from './rooms-notifier.ts';
import {
  assertRoomCapacity,
  assertRoomServiceable,
  findRoomAvailability,
  lockRoomContext,
  lockRooms,
  resolveEffectiveRoundingMinutes,
} from './rooms.public.ts';
import {
  createStudyRoomRecord,
  findLiveStudyRoom,
  findStudyRoomByCode,
  findStudyRoomById,
  hasActiveRoomRental,
  hasFutureRoomBooking,
  hasHalfOpenTargetConflict,
  hasOutstandingRoomRentalCharge,
  hasRoomRentalHistory,
  hasUnclosedCheckedInBooking,
  listActiveRoomRentals,
  listRoomRoundingSettingValues,
  listServiceableStudyRoomPage,
  listStudyRoomsPage,
  softDeleteStudyRoomRecord,
  studyRoomAuditState,
  studyRoomDto,
  type StudyRoomRecord,
  updateStudyRoomRecord,
  updateStudyRoomStatusRecord,
} from './rooms.repository.ts';
import type {
  CreateStudyRoomInput,
  EnterMaintenanceInput,
  MaintenanceResolutionInput,
  PatchStudyRoomInput,
  PublicRoomAvailabilityQuery,
  RoomListQuery,
} from './rooms.schema.ts';

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
}

async function assertRoomCodeAvailable(
  tx: Transaction,
  code: string,
  excludeId: number | undefined,
): Promise<void> {
  const existing = await findStudyRoomByCode(tx, code);
  if (existing !== null && existing.id !== excludeId) {
    throw new ApiError(409, 'ROOM_CODE_EXISTS');
  }
}

function mapRoomUniqueViolation(error: unknown): never {
  if (isUniqueConstraintError(error)) {
    throw new ApiError(409, 'ROOM_CODE_EXISTS');
  }
  throw error;
}

export function listRooms(token: string, query: RoomListQuery) {
  return transaction(async (tx) => {
    await authorize(tx, token);
    return listStudyRoomsPage(tx, query);
  }, 'RepeatableRead');
}

export function roomDetail(token: string, id: number) {
  return transaction(async (tx) => {
    await authorize(tx, token);
    const room = await findLiveStudyRoom(tx, id);
    if (!room) throw new ApiError(404, 'ROOM_NOT_FOUND');
    return studyRoomDto(room);
  });
}

const NO_ROUNDING_SETTING = { globalValue: null, roomValue: null };

/** One room of the anonymous availability calendar: no contact fields and no stay identifiers. */
export type PublicRoomAvailabilityItem = {
  id: number;
  code: string;
  name: string;
  capacity: number;
  hourlyRate: number;
  minimumDurationMinutes: number;
  roundingMinutes: number;
  slots: RoomSlot[];
  estimate: null;
};

export type PublicRoomAvailabilityResponse = {
  items: PublicRoomAvailabilityItem[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
  date: string;
  timeZone: typeof ROOM_AVAILABILITY_TIME_ZONE;
  window: null;
  advisoryNote: string;
  emptyMessage: string | null;
};

/**
 * Reads one page of serviceable study rooms for an anonymous caller and marks each room's full
 * opening-day grid. Count and page share one RepeatableRead snapshot. Every room reports its whole
 * 07:00-23:00 day and a `null` estimate, because no time window is requested.
 */
export function listPublicRoomAvailability(
  query: PublicRoomAvailabilityQuery,
): Promise<PublicRoomAvailabilityResponse> {
  return transaction(async (tx) => {
    const now = new Date();
    const interval = roomDayInterval(query.date);
    const { rows, totalItems } = await listServiceableStudyRoomPage(tx, query);
    const roomIds = rows.map((row) => row.id);
    const [busyRooms, roundingValues] = await Promise.all([
      findRoomAvailability(tx, {
        interval,
        guestCount: query.guestCount,
        roomIds,
        now,
      }),
      listRoomRoundingSettingValues(tx, roomIds),
    ]);
    const busyByRoom = new Map(
      busyRooms.map((room) => [room.id, room.busyIntervals]),
    );

    const items: PublicRoomAvailabilityItem[] = rows.map((row) => ({
      id: row.id,
      code: row.code,
      name: row.name,
      capacity: row.capacity,
      hourlyRate: row.hourlyRate,
      minimumDurationMinutes: row.minimumDurationMinutes,
      roundingMinutes: resolveEffectiveRoundingMinutes(
        roundingValues.get(row.id) ?? NO_ROUNDING_SETTING,
      ),
      slots: buildRoomDaySlots(interval, busyByRoom.get(row.id) ?? []),
      estimate: null,
    }));

    return {
      ...pageResult(items, query, totalItems),
      date: query.date,
      timeZone: ROOM_AVAILABILITY_TIME_ZONE,
      window: null,
      advisoryNote: ROOM_AVAILABILITY_ADVISORY_NOTE,
      emptyMessage: items.length === 0 ? ROOM_AVAILABILITY_EMPTY_MESSAGE : null,
    };
  }, 'RepeatableRead');
}

export function createRoom(token: string, input: CreateStudyRoomInput) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, ROOMS_MANAGE_PERMISSION);
    await assertRoomCodeAvailable(tx, input.code, undefined);

    let created;
    try {
      created = await createStudyRoomRecord(tx, input);
    } catch (error) {
      mapRoomUniqueViolation(error);
    }

    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_CREATED',
      entityType: STUDY_ROOM_ENTITY_TYPE,
      entityKey: { id: created.id },
      details: { after: studyRoomAuditState(created) },
    });
    return studyRoomDto(created);
  });
}

export function updateRoom(
  token: string,
  id: number,
  input: PatchStudyRoomInput,
) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, ROOMS_MANAGE_PERMISSION);
    await lockRooms(tx, [id]);
    const before = await findLiveStudyRoom(tx, id);
    if (!before) throw new ApiError(404, 'ROOM_NOT_FOUND');

    const candidateCode =
      input.code !== undefined && input.code !== before.code
        ? input.code
        : undefined;
    if (candidateCode !== undefined) {
      await assertRoomCodeAvailable(tx, candidateCode, id);
    }

    let updated;
    try {
      updated = await updateStudyRoomRecord(tx, id, input);
    } catch (error) {
      mapRoomUniqueViolation(error);
    }

    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_UPDATED',
      entityType: STUDY_ROOM_ENTITY_TYPE,
      entityKey: { id },
      details: {
        before: studyRoomAuditState(before),
        after: studyRoomAuditState(updated),
      },
    });
    return studyRoomDto(updated);
  });
}

export function deleteRoom(token: string, id: number) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, ROOMS_MANAGE_PERMISSION);
    await lockRooms(tx, [id]);
    const before = await findLiveStudyRoom(tx, id);
    if (!before) throw new ApiError(404, 'ROOM_NOT_FOUND');

    const now = new Date();
    if (await hasActiveRoomRental(tx, id)) {
      throw new ApiError(409, 'ROOM_IN_USE');
    }
    if (await hasFutureRoomBooking(tx, id, now)) {
      throw new ApiError(409, 'ROOM_HAS_FUTURE_BOOKING');
    }
    if (await hasOutstandingRoomRentalCharge(tx, id)) {
      throw new ApiError(409, 'ROOM_HAS_OUTSTANDING_CHARGE');
    }

    if (await hasRoomRentalHistory(tx, id)) {
      throw new ApiError(409, 'ROOM_HAS_RENTAL_HISTORY');
    }

    const deleted = await softDeleteStudyRoomRecord(tx, id, now);
    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_SOFT_DELETED',
      entityType: STUDY_ROOM_ENTITY_TYPE,
      entityKey: { id },
      details: {
        before: { ...studyRoomAuditState(before), deleted_at: null },
        after: {
          ...studyRoomAuditState(deleted),
          deleted_at: now.toISOString(),
        },
      },
    });
  });
}

function manualContactPhone(booking: HeldBookingMaintenanceSummary): string | null {
  return booking.email?.trim() ? null : booking.phone;
}

export function previewMaintenanceImpact(token: string, id: number) {
  return transaction(async (tx) => {
    await authorize(tx, token, ROOMS_MANAGE_PERMISSION);
    const room = await findLiveStudyRoom(tx, id);
    if (!room) throw new ApiError(404, 'ROOM_NOT_FOUND');

    const now = new Date();
    const [bookings, rentals] = await Promise.all([
      listUnexpiredHeldBookings(tx, id, now),
      listActiveRoomRentals(tx, id),
    ]);

    return {
      room: {
        id: room.id,
        code: room.code,
        name: room.name,
        status: room.status,
      },
      bookings: bookings.map((booking) => ({
        id: booking.id,
        contactName: booking.contactName,
        manualContactPhone: manualContactPhone(booking),
        guestCount: booking.guestCount,
        expectedCheckinAt: booking.expectedCheckinAt.toISOString(),
        expectedCheckoutAt: booking.expectedCheckoutAt.toISOString(),
      })),
      rentals: rentals.map((rental) => ({
        id: rental.id,
        contactName: rental.contactName,
        guestCount: rental.guestCount,
        checkedInAt: rental.checkedInAt.toISOString(),
        expectedCheckoutAt: rental.expectedCheckoutAt.toISOString(),
      })),
    };
  }, 'RepeatableRead');
}

async function applyMaintenanceResolution(
  tx: Transaction,
  sourceRoom: StudyRoomRecord,
  actorId: number,
  resolution: MaintenanceResolutionInput,
  booking: HeldBookingMaintenanceSummary,
): Promise<MaintenanceNotificationItem> {
  if (resolution.action === 'CANCEL') {
    await cancelHeldBookingForMaintenance(tx, {
      bookingId: booking.id,
      reason: resolution.reason,
      actorId,
    });
    return {
      kind: 'CANCEL',
      bookingId: booking.id,
      recipient: booking.email,
      sourceRoomCode: sourceRoom.code,
      sourceRoomName: sourceRoom.name,
      reason: resolution.reason,
      expectedCheckinAt: booking.expectedCheckinAt,
      expectedCheckoutAt: booking.expectedCheckoutAt,
    };
  }

  const targetRoom = await findStudyRoomById(tx, resolution.targetRoomId);
  if (targetRoom?.deletedAt !== null) {
    throw new ApiError(422, 'ROOM_UNAVAILABLE');
  }
  assertRoomServiceable(targetRoom);
  assertRoomCapacity(targetRoom, booking.guestCount);

  const conflict = await hasHalfOpenTargetConflict(
    tx,
    targetRoom.id,
    { start: booking.expectedCheckinAt, end: booking.expectedCheckoutAt },
    booking.id,
  );
  if (conflict) throw new ApiError(409, 'BOOKING_SLOT_TAKEN');

  await transferHeldBookingForMaintenance(tx, {
    bookingId: booking.id,
    targetRoomId: targetRoom.id,
    actorId,
  });
  return {
    kind: 'TRANSFER',
    bookingId: booking.id,
    recipient: booking.email,
    sourceRoomCode: sourceRoom.code,
    sourceRoomName: sourceRoom.name,
    targetRoomCode: targetRoom.code,
    targetRoomName: targetRoom.name,
    expectedCheckinAt: booking.expectedCheckinAt,
    expectedCheckoutAt: booking.expectedCheckoutAt,
  };
}

type ManualMaintenanceContact = {
  bookingId: number;
  contactName: string;
  phone: string;
} & (
  | { action: 'CANCEL' }
  | { action: 'TRANSFER'; targetRoomId: number }
);

/** Applies resolutions sequentially so later transfers see earlier in-batch transfers. */
async function applyMaintenanceResolutions(
  tx: Transaction,
  sourceRoom: StudyRoomRecord,
  actorId: number,
  resolutions: readonly MaintenanceResolutionInput[],
  affectedById: ReadonlyMap<number, HeldBookingMaintenanceSummary>,
) {
  const notifications: MaintenanceNotificationItem[] = [];
  const manualContacts: ManualMaintenanceContact[] = [];
  for (const resolution of resolutions) {
    const booking = affectedById.get(resolution.bookingId);
    if (!booking) throw new ApiError(409, 'ROOM_MAINTENANCE_PLAN_CHANGED');
    // Sequential execution is required so later transfers see earlier in-batch transfers on the same transaction.
    const item = await applyMaintenanceResolution(tx, sourceRoom, actorId, resolution, booking); // NOSONAR
    const phone = manualContactPhone(booking);
    if (phone === null) {
      notifications.push(item);
    } else {
      const contact = { bookingId: booking.id, contactName: booking.contactName, phone };
      manualContacts.push(
        resolution.action === 'TRANSFER'
          ? { ...contact, action: 'TRANSFER', targetRoomId: resolution.targetRoomId }
          : { ...contact, action: 'CANCEL' },
      );
    }
  }
  return { notifications, manualContacts };
}

async function lockAndVerifyAffectedBookings(
  tx: Transaction,
  roomId: number,
  resolutions: readonly MaintenanceResolutionInput[],
): Promise<Map<number, HeldBookingMaintenanceSummary>> {
  const now = new Date();
  const initialAffected = await listUnexpiredHeldBookings(tx, roomId, now);
  await lockBookings(tx, [
    ...initialAffected.map((booking) => booking.id),
    ...resolutions.map((resolution) => resolution.bookingId),
  ]);

  const affected = await listUnexpiredHeldBookings(tx, roomId, now);
  const affectedById = new Map(affected.map((booking) => [booking.id, booking]));
  const matches =
    affectedById.size === resolutions.length &&
    resolutions.every((resolution) => affectedById.has(resolution.bookingId));
  if (!matches) throw new ApiError(409, 'ROOM_MAINTENANCE_PLAN_CHANGED');
  return affectedById;
}

export async function enterMaintenance(
  token: string,
  id: number,
  input: EnterMaintenanceInput,
): Promise<{ manualContacts: ManualMaintenanceContact[] }> {
  const selfTransfer = input.resolutions.some(
    (resolution) =>
      resolution.action === 'TRANSFER' && resolution.targetRoomId === id,
  );
  if (selfTransfer) throw new ApiError(400, 'INVALID_INPUT');

  const targetRoomIds = input.resolutions
    .filter((item) => item.action === 'TRANSFER')
    .map((item) => item.targetRoomId);

  const { notifications, manualContacts } = await transaction(async (tx) => {
    const actor = await authorize(tx, token, ROOMS_MANAGE_PERMISSION);
    await lockRooms(tx, [id, ...targetRoomIds]);

    const sourceRoom = await findLiveStudyRoom(tx, id);
    if (!sourceRoom) throw new ApiError(404, 'ROOM_NOT_FOUND');
    if (sourceRoom.status === 'MAINTENANCE') {
      throw new ApiError(409, 'ROOM_ALREADY_IN_MAINTENANCE');
    }

    if (
      (await hasActiveRoomRental(tx, id)) ||
      (await hasUnclosedCheckedInBooking(tx, id))
    ) {
      throw new ApiError(409, 'ROOM_IN_USE');
    }

    const affectedById = await lockAndVerifyAffectedBookings(tx, id, input.resolutions);
    const contacts = await applyMaintenanceResolutions(
      tx,
      sourceRoom,
      actor.id,
      input.resolutions,
      affectedById,
    );

    await updateStudyRoomStatusRecord(tx, id, 'MAINTENANCE');
    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_UPDATED',
      entityType: STUDY_ROOM_ENTITY_TYPE,
      entityKey: { id },
      details: {
        before: { status: sourceRoom.status },
        after: { status: 'MAINTENANCE' },
      },
    });

    return contacts;
  });

  await notifyMaintenanceCustomers(id, notifications);
  return { manualContacts };
}

export function exitMaintenance(token: string, id: number) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, ROOMS_MANAGE_PERMISSION);
    const room = await lockRoomContext(tx, id);
    if (room.status !== 'MAINTENANCE') {
      throw new ApiError(409, 'ROOM_NOT_IN_MAINTENANCE');
    }
    await updateStudyRoomStatusRecord(tx, id, 'ACTIVE');
    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_UPDATED',
      entityType: STUDY_ROOM_ENTITY_TYPE,
      entityKey: { id },
      details: {
        before: { status: 'MAINTENANCE' },
        after: { status: 'ACTIVE' },
      },
    });
  });
}
