import { Prisma } from '../../generated/prisma/client.ts';
import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import { MILLISECONDS_PER_MINUTE } from '../../common/constants/time.constants.ts';
import { vietnamDate, type TimeWindow } from '../../common/utils/time-interval.ts';
import { pageResult } from '../../common/pagination.ts';
import { type Transaction, transaction } from '../../database/transaction.ts';
import { authorize, authorizeAnyOf } from '../auth/auth.service.ts';
import {
  bookingCodeFor,
  cancelHeldBookingForMaintenance,
  type HeldBookingMaintenanceSummary,
  listUnexpiredHeldBookings,
  lockBookings,
  readBookingPolicy,
  releaseExpiredHeldBookingsForRoom,
  type BookingHoldClock,
  transferHeldBookingForMaintenance,
} from '../bookings/bookings.public.ts';
import {
  ROOM_AVAILABILITY_ADVISORY_NOTE,
  ROOM_AVAILABILITY_EMPTY_MESSAGE,
  ROOM_AVAILABILITY_PERMISSIONS,
  ROOM_AVAILABILITY_TIME_ZONE,
  ROOMS_MANAGE_PERMISSION,
  STUDY_ROOM_ENTITY_TYPE,
  type RoomBusyIntervalStatus,
} from './rooms.constants.ts';
import {
  addVietnamDays,
  buildRoomDaySlots,
  estimateRoomPrice,
  roomDayInterval,
  roomWindowInterval,
  ROOM_DAY_END_TIME,
  ROOM_DAY_START_TIME,
  ROOM_SLOT_MINUTES,
  type RoomEstimate,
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
  type RoomAvailability,
  type RoomAvailabilityQuery,
  type RoomBusyInterval,
  type RoomBusyIntervalContact,
  type RoomBusyIntervalKind,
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
  listConflictingRoomIds,
  listRoomRoundingSettingValues,
  listServiceableStudyRoomPage,
  listServiceableStudyRooms,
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
  RoomAvailabilityQueryInput,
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

/** The requested half-open window, echoed with its instants on the fixed business offset. */
export type RoomAvailabilityWindow = {
  startTime: string;
  endTime: string;
  startsAt: string;
  endsAt: string;
};

/** One room of the availability calendar before contact redaction. */
export type RoomAvailabilityRoomFields = {
  id: number;
  code: string;
  name: string;
  capacity: number;
  hourlyRate: number;
  minimumDurationMinutes: number;
  amenities: string | null;
  roundingMinutes: number;
  slots: RoomSlot[];
  estimate: RoomEstimate | null;
};

/** An occupying stay as the assisted-booking screen sees it, with the occupant's representative contact. */
export type StaffRoomBusyInterval = {
  kind: RoomBusyIntervalKind;
  status: RoomBusyIntervalStatus;
  bookingId?: number;
  bookingCode?: string;
  rentalId?: number;
  startsAt: string;
  endsAt: string;
  contactName: string | null;
  phone: string | null;
};

export type StaffRoomAvailabilityItem = RoomAvailabilityRoomFields & {
  busyIntervals: StaffRoomBusyInterval[];
};

/** The Asia/Ho_Chi_Minh dates the booking rules currently accept, today first. */
export type RoomBookingWindow = {
  firstDate: string;
  lastDate: string;
};

type RoomAvailabilityEnvelope<Item> = {
  items: Item[];
  pagination: {
    page: number;
    pageSize: number;
    totalItems: number;
    totalPages: number;
  };
  date: string;
  timeZone: typeof ROOM_AVAILABILITY_TIME_ZONE;
  opensAt: typeof ROOM_DAY_START_TIME;
  closesAt: typeof ROOM_DAY_END_TIME;
  slotMinutes: typeof ROOM_SLOT_MINUTES;
  bookingWindow: RoomBookingWindow;
  window: RoomAvailabilityWindow | null;
  advisoryNote: string;
  emptyMessage: string | null;
};

export type PublicRoomAvailabilityResponse =
  RoomAvailabilityEnvelope<RoomAvailabilityRoomFields>;
export type StaffRoomAvailabilityResponse =
  RoomAvailabilityEnvelope<StaffRoomAvailabilityItem>;

type RequestedAvailabilityWindow = {
  startTime: string;
  endTime: string;
  interval: TimeWindow;
  durationMinutes: number;
};

function requestedAvailabilityWindow(
  query: RoomAvailabilityQueryInput,
): RequestedAvailabilityWindow | null {
  if (query.startTime === undefined || query.endTime === undefined) return null;
  const interval = roomWindowInterval(
    query.date,
    query.startTime,
    query.endTime,
  );
  return {
    startTime: query.startTime,
    endTime: query.endTime,
    interval,
    durationMinutes:
      (interval.end.getTime() - interval.start.getTime()) /
      MILLISECONDS_PER_MINUTE,
  };
}

type AvailabilityPageBase = {
  now: Date;
  dayInterval: TimeWindow;
  requestedWindow: RequestedAvailabilityWindow | null;
  rows: StudyRoomRecord[];
  totalItems: number;
};

/**
 * Shared read behind both availability calendars inside the caller transaction: a requested
 * window first excludes rooms with any effective conflict in it, then count and page share one
 * snapshot.
 */
async function availabilityPageBase(
  tx: Transaction,
  query: RoomAvailabilityQueryInput,
): Promise<AvailabilityPageBase> {
  const now = new Date();
  const dayInterval = roomDayInterval(query.date);
  const requestedWindow = requestedAvailabilityWindow(query);

  let excludeRoomIds: number[] = [];
  if (requestedWindow !== null) {
    const serviceable = await listServiceableStudyRooms(tx, {
      guestCount: query.guestCount,
      amenities: query.amenities,
    });
    excludeRoomIds = await listConflictingRoomIds(
      tx,
      serviceable.map((room) => room.id),
      requestedWindow.interval,
      now,
    );
  }

  const { rows, totalItems } = await listServiceableStudyRoomPage(tx, {
    guestCount: query.guestCount,
    amenities: query.amenities,
    sort: query.sort,
    page: query.page,
    pageSize: query.pageSize,
    excludeRoomIds,
  });
  return {
    now,
    dayInterval,
    requestedWindow,
    rows,
    totalItems,
  };
}

/** Room fields shared by the anonymous and staff calendars: full day grid plus advisory estimate. */
function availabilityRoomFields(
  row: StudyRoomRecord,
  roundingValues: Map<
    number,
    { globalValue: string | null; roomValue: string | null }
  >,
  dayInterval: TimeWindow,
  busyIntervals: readonly { startsAt: Date; endsAt: Date }[],
  requestedWindow: RequestedAvailabilityWindow | null,
): RoomAvailabilityRoomFields {
  const roundingMinutes = resolveEffectiveRoundingMinutes(
    roundingValues.get(row.id) ?? NO_ROUNDING_SETTING,
  );
  return {
    id: row.id,
    code: row.code,
    name: row.name,
    capacity: row.capacity,
    hourlyRate: row.hourlyRate,
    minimumDurationMinutes: row.minimumDurationMinutes,
    amenities: row.amenities,
    roundingMinutes,
    slots: buildRoomDaySlots(dayInterval, busyIntervals),
    estimate:
      requestedWindow === null
        ? null
        : estimateRoomPrice({
            hourlyRate: row.hourlyRate,
            minimumDurationMinutes: row.minimumDurationMinutes,
            roundingMinutes,
            durationMinutes: requestedWindow.durationMinutes,
          }),
  };
}

function availabilityEnvelope<Item>(
  query: RoomAvailabilityQueryInput,
  page: AvailabilityPage<Item>,
  bookingHorizonDays: number,
): RoomAvailabilityEnvelope<Item> {
  const firstDate = vietnamDate(page.now);
  return {
    ...pageResult(page.items, query, page.totalItems),
    date: query.date,
    timeZone: ROOM_AVAILABILITY_TIME_ZONE,
    opensAt: ROOM_DAY_START_TIME,
    closesAt: ROOM_DAY_END_TIME,
    slotMinutes: ROOM_SLOT_MINUTES,
    bookingWindow: {
      firstDate,
      lastDate: addVietnamDays(firstDate, bookingHorizonDays - 1),
    },
    window:
      page.requestedWindow === null
        ? null
        : {
            startTime: page.requestedWindow.startTime,
            endTime: page.requestedWindow.endTime,
            startsAt: page.requestedWindow.interval.start.toISOString(),
            endsAt: page.requestedWindow.interval.end.toISOString(),
          },
    advisoryNote: ROOM_AVAILABILITY_ADVISORY_NOTE,
    emptyMessage:
      page.items.length === 0 ? ROOM_AVAILABILITY_EMPTY_MESSAGE : null,
  };
}

type AvailabilityPage<Item> = {
  items: Item[];
  requestedWindow: RequestedAvailabilityWindow | null;
  totalItems: number;
  now: Date;
};

/** The busy-interval lookup both calendars issue, before adding contact visibility. */
function availabilityBusyQuery(
  query: RoomAvailabilityQueryInput,
  base: AvailabilityPageBase,
): RoomAvailabilityQuery {
  return {
    interval: base.dayInterval,
    guestCount: query.guestCount,
    roomIds: base.rows.map((row) => row.id),
    now: base.now,
  };
}

/**
 * Builds one availability page inside the caller transaction. Both calendars share this
 * RepeatableRead flow; they differ only in whether occupying stays carry contacts and in how the
 * page items expose them.
 */
async function availabilityPageItems<Interval extends RoomBusyInterval, Item>(
  tx: Transaction,
  query: RoomAvailabilityQueryInput,
  readBusyRooms: (base: AvailabilityPageBase) => Promise<
    RoomAvailability<Interval>[]
  >,
  toItem: (
    fields: RoomAvailabilityRoomFields,
    busyIntervals: readonly Interval[],
  ) => Item,
): Promise<AvailabilityPage<Item>> {
  const base = await availabilityPageBase(tx, query);
  const [busyRooms, roundingValues] = await Promise.all([
    readBusyRooms(base),
    listRoomRoundingSettingValues(
      tx,
      base.rows.map((row) => row.id),
    ),
  ]);
  const busyByRoom = new Map(
    busyRooms.map((room) => [room.id, room.busyIntervals]),
  );
  const items = base.rows.map((row) => {
    const busyIntervals = busyByRoom.get(row.id) ?? [];
    return toItem(
      availabilityRoomFields(
        row,
        roundingValues,
        base.dayInterval,
        busyIntervals,
        base.requestedWindow,
      ),
      busyIntervals,
    );
  });
  return {
    items,
    requestedWindow: base.requestedWindow,
    totalItems: base.totalItems,
    now: base.now,
  };
}

/**
 * Reads one page of serviceable study rooms for an anonymous caller and marks each room's full
 * opening-day grid. A requested time window excludes rooms with any effective conflict in it.
 */
export function listPublicRoomAvailability(
  query: RoomAvailabilityQueryInput,
  bookingHorizonDays: number,
): Promise<PublicRoomAvailabilityResponse> {
  return transaction(async (tx) => {
    const page = await availabilityPageItems(
      tx,
      query,
      (base) => findRoomAvailability(tx, availabilityBusyQuery(query, base)),
      (fields) => fields,
    );
    return availabilityEnvelope(query, page, bookingHorizonDays);
  }, 'RepeatableRead');
}

/** Occupying stays in start-time order, then stay ID, so the same snapshot always reads the same. */
function staffBusyIntervals(
  intervals: readonly RoomBusyIntervalContact[],
): StaffRoomBusyInterval[] {
  return [...intervals]
    .sort(
      (left, right) =>
        left.startsAt.getTime() - right.startsAt.getTime() ||
        (left.bookingId ?? left.rentalId ?? 0) -
          (right.bookingId ?? right.rentalId ?? 0) ||
        left.kind.localeCompare(right.kind) ||
        left.endsAt.getTime() - right.endsAt.getTime(),
    )
    .map((busy) => ({
      kind: busy.kind,
      status: busy.status,
      ...(busy.bookingId === undefined
        ? {}
        : {
            bookingId: busy.bookingId,
            bookingCode: bookingCodeFor(busy.bookingId),
          }),
      ...(busy.rentalId === undefined ? {} : { rentalId: busy.rentalId }),
      startsAt: busy.startsAt.toISOString(),
      endsAt: busy.endsAt.toISOString(),
      contactName: busy.contactName,
      phone: busy.phone,
    }));
}

/**
 * Serves the assisted-booking calendar to staff holding `rooms.manage` or `sales.manage`. The
 * calendar, window filtering, paging, and estimate match the anonymous lookup; each room adds the
 * occupying bookings and active rentals with their representative contact.
 */
export function listStaffRoomAvailability(
  token: string,
  query: RoomAvailabilityQueryInput,
  bookingHorizonDays: number,
): Promise<StaffRoomAvailabilityResponse> {
  return transaction(async (tx) => {
    await authorizeAnyOf(tx, token, ROOM_AVAILABILITY_PERMISSIONS);
    const page = await availabilityPageItems(
      tx,
      query,
      (base) =>
        findRoomAvailability(tx, {
          ...availabilityBusyQuery(query, base),
          includeContacts: true,
        }),
      (fields, busyIntervals) => ({
        ...fields,
        busyIntervals: staffBusyIntervals(busyIntervals),
      }),
    );
    return availabilityEnvelope(query, page, bookingHorizonDays);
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
  clock: BookingHoldClock,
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

  const interval = { start: booking.expectedCheckinAt, end: booking.expectedCheckoutAt };
  const conflict = await hasHalfOpenTargetConflict(tx, targetRoom.id, interval, booking.id, clock);
  if (conflict) throw new ApiError(409, 'BOOKING_SLOT_TAKEN');
  await releaseExpiredHeldBookingsForRoom(tx, { roomId: targetRoom.id, interval, actorId, ...clock });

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
  clock: BookingHoldClock,
) {
  const notifications: MaintenanceNotificationItem[] = [];
  const manualContacts: ManualMaintenanceContact[] = [];
  for (const resolution of resolutions) {
    const booking = affectedById.get(resolution.bookingId);
    if (!booking) throw new ApiError(409, 'ROOM_MAINTENANCE_PLAN_CHANGED');
    // Sequential execution is required so later transfers see earlier in-batch transfers on the same transaction.
    const item = await applyMaintenanceResolution(tx, sourceRoom, actorId, resolution, booking, clock); // NOSONAR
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
  clock: BookingHoldClock,
): Promise<Map<number, HeldBookingMaintenanceSummary>> {
  const { now, holdGraceMinutes } = clock;
  const initialAffected = await listUnexpiredHeldBookings(tx, roomId, now, holdGraceMinutes);
  await lockBookings(tx, [
    ...initialAffected.map((booking) => booking.id),
    ...resolutions.map((resolution) => resolution.bookingId),
  ]);

  const affected = await listUnexpiredHeldBookings(tx, roomId, now, holdGraceMinutes);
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

    const now = new Date();
    const { holdGraceMinutes } = await readBookingPolicy(tx);
    const clock = { now, holdGraceMinutes };
    const affectedById = await lockAndVerifyAffectedBookings(
      tx,
      id,
      input.resolutions,
      clock,
    );
    const contacts = await applyMaintenanceResolutions(
      tx,
      sourceRoom,
      actor.id,
      input.resolutions,
      affectedById,
      clock,
    );
    const released = await releaseExpiredHeldBookingsForRoom(tx, {
      roomId: id,
      ...clock,
      actorId: actor.id,
    });
    if (
      released.some(
        ({ booking, applied }) => !applied && booking.status === 'HELD',
      )
    ) {
      throw new ApiError(409, 'ROOM_MAINTENANCE_PLAN_CHANGED');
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
