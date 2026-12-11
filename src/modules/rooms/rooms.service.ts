import { Prisma } from '../../generated/prisma/client.ts';
import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import { type Transaction, transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import {
  cancelHeldBookingForMaintenance,
  type HeldBookingMaintenanceSummary,
  listOverlappingHeldBookings,
  lockBookings,
  transferHeldBookingForMaintenance,
} from '../bookings/bookings.public.ts';
import type { TimeWindow } from '../../common/utils/time-interval.ts';
import {
  ROOMS_MANAGE_PERMISSION,
  STUDY_ROOM_ENTITY_TYPE,
} from './rooms.constants.ts';
import {
  type MaintenanceNotificationItem,
  notifyMaintenanceCustomers,
} from './rooms-notifier.ts';
import {
  assertRoomCapacity,
  assertRoomServiceable,
  lockRoomContext,
  lockRooms,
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
  hasUnclosedCheckedInBooking,
  listOverlappingActiveRentals,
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
  MaintenanceImpactQuery,
  MaintenanceResolutionInput,
  PatchStudyRoomInput,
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

export function previewMaintenanceImpact(
  token: string,
  id: number,
  query: MaintenanceImpactQuery,
) {
  return transaction(async (tx) => {
    await authorize(tx, token, ROOMS_MANAGE_PERMISSION);
    const room = await findLiveStudyRoom(tx, id);
    if (!room) throw new ApiError(404, 'ROOM_NOT_FOUND');

    const window: TimeWindow = {
      start: new Date(query.windowStart),
      end: new Date(query.windowEnd),
    };
    const [bookings, rentals] = await Promise.all([
      listOverlappingHeldBookings(tx, id, window),
      listOverlappingActiveRentals(tx, id, window.end),
    ]);

    return {
      room: {
        id: room.id,
        code: room.code,
        name: room.name,
        status: room.status,
      },
      windowStart: window.start.toISOString(),
      windowEnd: window.end.toISOString(),
      bookings: bookings.map((booking) => ({
        id: booking.id,
        contactName: booking.contactName,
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

/** Applies resolutions sequentially so later transfers see earlier in-batch transfers. */
async function applyMaintenanceResolutions(
  tx: Transaction,
  sourceRoom: StudyRoomRecord,
  actorId: number,
  resolutions: readonly MaintenanceResolutionInput[],
  affectedById: ReadonlyMap<number, HeldBookingMaintenanceSummary>,
): Promise<MaintenanceNotificationItem[]> {
  const notifications: MaintenanceNotificationItem[] = [];
  for (const resolution of resolutions) {
    const booking = affectedById.get(resolution.bookingId);
    if (!booking) throw new ApiError(409, 'ROOM_MAINTENANCE_PLAN_CHANGED');
    // Sequential execution is required so later transfers see earlier in-batch transfers on the same transaction.
    const item = await applyMaintenanceResolution(tx, sourceRoom, actorId, resolution, booking); // NOSONAR
    notifications.push(item);
  }
  return notifications;
}

async function lockAndVerifyAffectedBookings(
  tx: Transaction,
  roomId: number,
  window: TimeWindow,
  resolutions: readonly MaintenanceResolutionInput[],
): Promise<Map<number, HeldBookingMaintenanceSummary>> {
  const initialAffected = await listOverlappingHeldBookings(tx, roomId, window);
  await lockBookings(tx, [
    ...initialAffected.map((booking) => booking.id),
    ...resolutions.map((resolution) => resolution.bookingId),
  ]);

  const affected = await listOverlappingHeldBookings(tx, roomId, window);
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
): Promise<void> {
  const selfTransfer = input.resolutions.some(
    (resolution) =>
      resolution.action === 'TRANSFER' && resolution.targetRoomId === id,
  );
  if (selfTransfer) throw new ApiError(400, 'INVALID_INPUT');

  const window: TimeWindow = {
    start: new Date(input.windowStart),
    end: new Date(input.windowEnd),
  };
  const targetRoomIds = input.resolutions
    .filter((item) => item.action === 'TRANSFER')
    .map((item) => item.targetRoomId);

  const notifications = await transaction(async (tx) => {
    const actor = await authorize(tx, token, ROOMS_MANAGE_PERMISSION);
    await lockRooms(tx, [id, ...targetRoomIds]);

    const sourceRoom = await findLiveStudyRoom(tx, id);
    if (!sourceRoom) throw new ApiError(404, 'ROOM_NOT_FOUND');
    if (sourceRoom.status === 'MAINTENANCE') {
      throw new ApiError(409, 'ROOM_ALREADY_IN_MAINTENANCE');
    }

    const affectedById = await lockAndVerifyAffectedBookings(
      tx,
      id,
      window,
      input.resolutions,
    );

    const activeRentals = await listOverlappingActiveRentals(tx, id, window.end);
    if (
      activeRentals.length > 0 ||
      (await hasUnclosedCheckedInBooking(tx, id, window))
    ) {
      throw new ApiError(409, 'ROOM_IN_USE');
    }

    const plannedNotifications = await applyMaintenanceResolutions(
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
        windowStart: window.start.toISOString(),
        windowEnd: window.end.toISOString(),
      },
    });

    return plannedNotifications;
  });

  await notifyMaintenanceCustomers(id, notifications);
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
