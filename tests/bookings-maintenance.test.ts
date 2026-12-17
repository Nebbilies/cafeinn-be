import assert from 'node:assert/strict';
import test from 'node:test';
import { MILLISECONDS_PER_MINUTE } from '../src/common/constants/time.constants.ts';
import { BOOKING_HOLD_GRACE_SETTING_KEY } from '../src/modules/bookings/bookings.constants.ts';
import {
  releaseDueHeldBookings,
  releaseExpiredHeldBookingsForRoom,
} from '../src/modules/bookings/bookings.lifecycle.ts';
import { isEffectiveHold } from '../src/modules/bookings/bookings.policy.ts';
import { bookingCancellationReason } from '../src/modules/bookings/bookings.schema.ts';
import { createFakeBookingStore } from './support/bookings-unit-tx.ts';

test('maintenance cancellation reason trims surrounding spaces and rejects empty or oversized input', () => {
  assert.equal(
    bookingCancellationReason.parse('  AC repair required  '),
    'AC repair required',
  );
  assert.equal(
    bookingCancellationReason.parse('a'.repeat(255)),
    'a'.repeat(255),
  );
  for (const invalid of ['', '   ', '\t\n', 'a'.repeat(256)]) {
    assert.equal(
      bookingCancellationReason.safeParse(invalid).success,
      false,
      JSON.stringify(invalid),
    );
  }
});

test('releaseExpiredHeldBookingsForRoom finalizes expired holds on the target room and blocks grace reactivation', async () => {
  const now = new Date('2027-01-10T11:00:00.000Z');
  const pastExpiredStart = new Date(now.getTime() - 180 * MILLISECONDS_PER_MINUTE);
  const pastExpiredEnd = new Date(now.getTime() - 60 * MILLISECONDS_PER_MINUTE);
  const ongoingExpiredStart = new Date(now.getTime() - 50 * MILLISECONDS_PER_MINUTE);
  const ongoingExpiredEnd = new Date(now.getTime() + 70 * MILLISECONDS_PER_MINUTE);
  const insideGraceStart = new Date(now.getTime() - 10 * MILLISECONDS_PER_MINUTE);
  const insideGraceEnd = new Date(now.getTime() + 50 * MILLISECONDS_PER_MINUTE);

  const store = createFakeBookingStore({
    bookings: [
      {
        id: 31,
        roomId: 1,
        contactName: 'Past Expired',
        phone: '84900000031',
        email: null,
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: pastExpiredStart,
        expectedCheckoutAt: pastExpiredEnd,
        status: 'HELD',
        createdAt: pastExpiredStart,
      },
      {
        id: 32,
        roomId: 1,
        contactName: 'Ongoing Expired',
        phone: '84900000032',
        email: null,
        channel: 'STAFF_ASSISTED',
        guestCount: 2,
        expectedCheckinAt: ongoingExpiredStart,
        expectedCheckoutAt: ongoingExpiredEnd,
        status: 'HELD',
        createdAt: ongoingExpiredStart,
      },
      {
        id: 33,
        roomId: 1,
        contactName: 'Inside Grace',
        phone: '84900000033',
        email: null,
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: insideGraceStart,
        expectedCheckoutAt: insideGraceEnd,
        status: 'HELD',
        createdAt: insideGraceStart,
      },
      {
        id: 34,
        roomId: 1,
        contactName: 'Checked In',
        phone: '84900000034',
        email: null,
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: pastExpiredStart,
        expectedCheckoutAt: pastExpiredEnd,
        status: 'CHECKED_IN',
        createdAt: pastExpiredStart,
      },
      {
        id: 35,
        roomId: 2,
        contactName: 'Active Room Unreplaced Expired',
        phone: '84900000035',
        email: null,
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: ongoingExpiredStart,
        expectedCheckoutAt: ongoingExpiredEnd,
        status: 'HELD',
        createdAt: ongoingExpiredStart,
      },
    ],
  });

  store.settings.set(BOOKING_HOLD_GRACE_SETTING_KEY, '120');
  const transitions = await releaseExpiredHeldBookingsForRoom(store.tx, {
    roomId: 1,
    now,
    holdGraceMinutes: 45,
    actorId: 9,
  });
  assert.deepEqual(
    transitions.map(({ booking, applied }) => [booking.id, booking.status, applied]),
    [
      [31, 'NO_SHOW', true],
      [32, 'NO_SHOW', true],
    ],
  );
  assert.equal(store.bookings.find((row) => row.id === 33)?.status, 'HELD');
  assert.equal(store.bookings.find((row) => row.id === 34)?.status, 'CHECKED_IN');
  assert.equal(store.bookings.find((row) => row.id === 35)?.status, 'HELD');
  assert.equal(store.audits.length, 2);
  assert.deepEqual(
    store.audits.map((entry) => [entry.action, entry.employeeId, entry.entityKey]),
    [
      ['BOOKING_HOLD_RELEASED', 9, { id: 31 }],
      ['BOOKING_HOLD_RELEASED', 9, { id: 32 }],
    ],
  );

  // Increasing hold_grace_minutes later cannot reactivate the finalized bookings on room 1,
  // while room 2's unreplaced expired hold still honors the increased grace.
  store.settings.set(BOOKING_HOLD_GRACE_SETTING_KEY, '240');
  const postIncrease = await releaseDueHeldBookings(store.tx, {
    bookingIds: [31, 32, 35],
    now,
  });
  assert.deepEqual(
    postIncrease.map(({ booking, applied }) => [booking.id, booking.status, applied]),
    [
      [31, 'NO_SHOW', false],
      [32, 'NO_SHOW', false],
      [35, 'HELD', false],
    ],
  );
  assert.equal(isEffectiveHold(store.bookings[0]!, now, 240), false);
  assert.equal(isEffectiveHold(store.bookings[1]!, now, 240), false);
  assert.equal(isEffectiveHold(store.bookings[4]!, now, 240), true);
});
