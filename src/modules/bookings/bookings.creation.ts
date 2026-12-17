import { ApiError } from '../../common/api-error.ts';
import { audit } from '../../common/audit/audit.ts';
import {
  bookingIdentityKeys,
  normalizeEmail,
  normalizePhone,
} from '../../common/booking-identity.ts';
import { MILLISECONDS_PER_MINUTE } from '../../common/constants/time.constants.ts';
import type { TimeWindow } from '../../common/utils/time-interval.ts';
import type { Transaction } from '../../database/transaction.ts';
import {
  assertRoomCapacity,
  assertRoomServiceable,
  estimateRoomPrice,
  hasRoomIntervalConflict,
  lockRoomContext,
  readEffectiveRoomPricing,
  type RoomContext,
  type RoomEstimate,
} from '../rooms/rooms.public.ts';
import { ROOM_BOOKING_ENTITY_TYPE } from './bookings.constants.ts';
import { assertOnlineBookingWindow } from './utils/online-booking-window.ts';
import { releaseDueHeldBookings } from './bookings.lifecycle.ts';
import {
  holdCutoff,
  readBookingPolicy,
  type BookingPolicy,
} from './bookings.policy.ts';
import {
  createHeldRoomBookingRecord,
  listExpiredHeldBookingIdsForRoom,
  lockCustomerBookingOverlapRows,
  lockRoomBookingCreation,
  type CustomerBookingOverlapRow,
  type RoomBookingRecordRow,
} from './bookings.repository.ts';

/** Everything booking creation needs, independent of how the request reached the module. */
export type RoomBookingCreation = {
  roomId: number;
  contactName: string;
  phone: string;
  email: string | null;
  guestCount: number;
  /** Half-open requested interval `[start, end)`. */
  interval: TimeWindow;
} & (
  | { channel: 'ONLINE'; bookingHorizonDays: number; employeeId?: never }
  | { channel: 'STAFF_ASSISTED'; employeeId: number }
);

/** A created booking with the room reference, advisory price, and policy the response needs. */
export type CreatedRoomBooking = {
  booking: RoomBookingRecordRow;
  room: Pick<RoomContext, 'id' | 'code' | 'name'>;
  estimate: RoomEstimate;
  /** The active policy, read in the creating transaction, so callers never read it again. */
  policy: BookingPolicy;
};

/** Returns expired overlapping holds after checking the guest has no effective overlap. */
function findDisplacedCustomerHoldIds(
  rows: readonly CustomerBookingOverlapRow[],
  identity: { phone: string; email: string | null },
  cutoff: Date,
): number[] {
  const wanted = new Set(bookingIdentityKeys(identity));
  const matches = rows.filter(({ phone, email }) =>
    bookingIdentityKeys({ phone, email }).some((key) => wanted.has(key)),
  );
  if (matches.some((row) => row.status === 'CHECKED_IN' || row.expectedCheckinAt > cutoff)) {
    throw new ApiError(409, 'CUSTOMER_BOOKING_CONFLICT');
  }
  return matches.map(({ id }) => id);
}

/** Advisory estimate: the room minimum duration is a billing floor, never a locked price. */
function advisoryEstimate(
  pricing: { hourlyRate: number; minimumDurationMinutes: number; roundingMinutes: number },
  interval: TimeWindow,
): RoomEstimate {
  const durationMinutes =
    (interval.end.getTime() - interval.start.getTime()) / MILLISECONDS_PER_MINUTE;
  return estimateRoomPrice({ ...pricing, durationMinutes });
}

/**
 * Locks the shared creation row before the target room. Both online and assisted
 * paths keep the locks through the overlap checks, insert, and audit.
 */
export async function createHeldRoomBooking(
  tx: Transaction,
  input: RoomBookingCreation,
): Promise<CreatedRoomBooking> {
  const phone = normalizePhone(input.phone);
  if (phone === null) throw new ApiError(400, 'INVALID_INPUT');
  const email = normalizeEmail(input.email);

  await lockRoomBookingCreation(tx);
  const room = await lockRoomContext(tx, input.roomId);
  assertRoomServiceable(room);
  assertRoomCapacity(room, input.guestCount);

  const overlappingBookings = await lockCustomerBookingOverlapRows(tx, input.interval);
  const now = new Date();
  if (input.channel === 'ONLINE') {
    assertOnlineBookingWindow(input.interval.start, input.bookingHorizonDays, now);
  }
  const policy = await readBookingPolicy(tx);
  // The guest identity is checked first so a repeated booking is always reported as the
  // guest conflict, even when it also collides with the room it already occupies.
  const cutoff = holdCutoff(now, policy.holdGraceMinutes);
  const customerHoldIds = findDisplacedCustomerHoldIds(overlappingBookings, { phone, email }, cutoff);
  if (await hasRoomIntervalConflict(tx, room.id, input.interval, now, policy.holdGraceMinutes)) {
    throw new ApiError(409, 'BOOKING_SLOT_TAKEN');
  }

  const roomHoldIds = await listExpiredHeldBookingIdsForRoom(tx, room.id, cutoff, input.interval);
  const released = await releaseDueHeldBookings(tx, {
    bookingIds: [...roomHoldIds, ...customerHoldIds],
    now,
    holdGraceMinutes: policy.holdGraceMinutes,
    actorId: input.employeeId,
  });
  if (
    released.some(
      ({ booking, applied }) => !applied && booking.status === 'HELD',
    )
  ) {
    throw new ApiError(409, 'BOOKING_SLOT_TAKEN');
  }

  const pricing = await readEffectiveRoomPricing(tx, room.id);
  const estimate = advisoryEstimate(pricing, input.interval);
  if (input.channel === 'ONLINE') {
    assertOnlineBookingWindow(input.interval.start, input.bookingHorizonDays);
  }
  const booking = await createHeldRoomBookingRecord(tx, {
    roomId: room.id,
    contactName: input.contactName,
    phone,
    email,
    channel: input.channel,
    guestCount: input.guestCount,
    startsAt: input.interval.start,
    endsAt: input.interval.end,
  });
  await audit(tx, {
    employeeId: input.employeeId,
    action: 'BOOKING_CREATED',
    entityType: ROOM_BOOKING_ENTITY_TYPE,
    entityKey: { id: booking.id },
    details: {
      roomId: room.id,
      channel: input.channel,
      guestCount: input.guestCount,
      expectedCheckinAt: input.interval.start.toISOString(),
      expectedCheckoutAt: input.interval.end.toISOString(),
      estimateAmount: estimate.amount,
      estimateBillableMinutes: estimate.billableMinutes,
    },
  });

  return {
    booking,
    room: { id: room.id, code: room.code, name: room.name },
    estimate,
    policy,
  };
}
