import { Prisma } from '../../generated/prisma/client.ts';
import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import { transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import {
  cancelHeldBookingForMaintenance,
  listOverlappingHeldBookings,
  lockBookings,
  transferHeldBookingForMaintenance,
} from '../bookings/bookings.public.ts';
import {
  ROOMS_MANAGE_PERMISSION,
  STUDY_ROOM_ENTITY_TYPE,
} from './rooms.constants.ts';
import {
  type MailSender,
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
  updateStudyRoomRecord,
  updateStudyRoomStatusRecord,
} from './rooms.repository.ts';
import type {
  CreateStudyRoomInput,
  EnterMaintenanceInput,
  MaintenanceImpactQuery,
  PatchStudyRoomInput,
  RoomListQuery,
} from './rooms.schema.ts';

function isUniqueConstraintError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === 'P2002'
  );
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
    const existing = await findStudyRoomByCode(tx, input.code);
    if (existing) throw new ApiError(409, 'ROOM_CODE_EXISTS');

    try {
      const created = await createStudyRoomRecord(tx, input);
      await audit(tx, {
        employeeId: actor.id,
        action: 'RECORD_CREATED',
        entityType: STUDY_ROOM_ENTITY_TYPE,
        entityKey: { id: created.id },
        details: { after: studyRoomAuditState(created) },
      });
      return studyRoomDto(created);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ApiError(409, 'ROOM_CODE_EXISTS');
      }
      throw error;
    }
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

    if (input.code !== undefined && input.code !== before.code) {
      const existing = await findStudyRoomByCode(tx, input.code);
      if (existing && existing.id !== id) {
        throw new ApiError(409, 'ROOM_CODE_EXISTS');
      }
    }

    try {
      const updated = await updateStudyRoomRecord(tx, id, input);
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
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new ApiError(409, 'ROOM_CODE_EXISTS');
      }
      throw error;
    }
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

    const deletedAt = new Date();
    const deleted = await softDeleteStudyRoomRecord(tx, id, deletedAt);
    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_SOFT_DELETED',
      entityType: STUDY_ROOM_ENTITY_TYPE,
      entityKey: { id },
      details: {
        before: { ...studyRoomAuditState(before), deleted_at: null },
        after: {
          ...studyRoomAuditState(deleted),
          deleted_at: deletedAt.toISOString(),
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

    const windowStart = new Date(query.windowStart);
    const windowEnd = new Date(query.windowEnd);
    const [bookings, rentals] = await Promise.all([
      listOverlappingHeldBookings(tx, id, windowStart, windowEnd),
      listOverlappingActiveRentals(tx, id, windowEnd),
    ]);

    return {
      room: {
        id: room.id,
        code: room.code,
        name: room.name,
        status: room.status,
      },
      windowStart: windowStart.toISOString(),
      windowEnd: windowEnd.toISOString(),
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

export async function enterMaintenance(
  token: string,
  id: number,
  input: EnterMaintenanceInput,
  sender?: MailSender,
): Promise<void> {
  for (const resolution of input.resolutions) {
    if (resolution.action === 'TRANSFER' && resolution.targetRoomId === id) {
      throw new ApiError(400, 'INVALID_INPUT');
    }
  }

  const windowStart = new Date(input.windowStart);
  const windowEnd = new Date(input.windowEnd);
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

    const activeRentals = await listOverlappingActiveRentals(tx, id, windowEnd);
    if (
      activeRentals.length > 0 ||
      (await hasUnclosedCheckedInBooking(tx, id, windowStart, windowEnd))
    ) {
      throw new ApiError(409, 'ROOM_IN_USE');
    }

    const initialAffected = await listOverlappingHeldBookings(
      tx,
      id,
      windowStart,
      windowEnd,
    );
    const lockIds = [
      ...initialAffected.map((booking) => booking.id),
      ...input.resolutions.map((resolution) => resolution.bookingId),
    ];
    await lockBookings(tx, lockIds);

    const affected = await listOverlappingHeldBookings(
      tx,
      id,
      windowStart,
      windowEnd,
    );
    const affectedById = new Map(
      affected.map((booking) => [booking.id, booking]),
    );
    if (
      affectedById.size !== input.resolutions.length ||
      input.resolutions.some(
        (resolution) => !affectedById.has(resolution.bookingId),
      )
    ) {
      throw new ApiError(409, 'ROOM_MAINTENANCE_PLAN_CHANGED');
    }

    const plannedNotifications: MaintenanceNotificationItem[] = [];
    for (const resolution of input.resolutions) {
      const booking = affectedById.get(resolution.bookingId);
      if (!booking) throw new ApiError(409, 'ROOM_MAINTENANCE_PLAN_CHANGED');

      if (resolution.action === 'TRANSFER') {
        const targetRoom = await findStudyRoomById(tx, resolution.targetRoomId);
        if (!targetRoom || targetRoom.deletedAt !== null) {
          throw new ApiError(422, 'ROOM_UNAVAILABLE');
        }
        assertRoomServiceable(targetRoom);
        assertRoomCapacity(targetRoom, booking.guestCount);

        const conflict = await hasHalfOpenTargetConflict(
          tx,
          targetRoom.id,
          booking.expectedCheckinAt,
          booking.expectedCheckoutAt,
          booking.id,
        );
        if (conflict) throw new ApiError(409, 'BOOKING_SLOT_TAKEN');

        await transferHeldBookingForMaintenance(tx, {
          bookingId: booking.id,
          targetRoomId: targetRoom.id,
          actorId: actor.id,
        });
        plannedNotifications.push({
          kind: 'TRANSFER',
          bookingId: booking.id,
          recipient: booking.email,
          sourceRoomCode: sourceRoom.code,
          sourceRoomName: sourceRoom.name,
          targetRoomCode: targetRoom.code,
          targetRoomName: targetRoom.name,
          expectedCheckinAt: booking.expectedCheckinAt,
          expectedCheckoutAt: booking.expectedCheckoutAt,
        });
      } else {
        await cancelHeldBookingForMaintenance(tx, {
          bookingId: booking.id,
          reason: resolution.reason,
          actorId: actor.id,
        });
        plannedNotifications.push({
          kind: 'CANCEL',
          bookingId: booking.id,
          recipient: booking.email,
          sourceRoomCode: sourceRoom.code,
          sourceRoomName: sourceRoom.name,
          reason: resolution.reason,
          expectedCheckinAt: booking.expectedCheckinAt,
          expectedCheckoutAt: booking.expectedCheckoutAt,
        });
      }
    }

    await updateStudyRoomStatusRecord(tx, id, 'MAINTENANCE');
    await audit(tx, {
      employeeId: actor.id,
      action: 'RECORD_UPDATED',
      entityType: STUDY_ROOM_ENTITY_TYPE,
      entityKey: { id },
      details: {
        before: { status: sourceRoom.status },
        after: { status: 'MAINTENANCE' },
        windowStart: windowStart.toISOString(),
        windowEnd: windowEnd.toISOString(),
      },
    });

    return plannedNotifications;
  });

  await notifyMaintenanceCustomers(id, notifications, sender);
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
