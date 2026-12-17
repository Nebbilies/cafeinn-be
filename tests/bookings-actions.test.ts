import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { MILLISECONDS_PER_MINUTE } from '../src/common/constants/time.constants.ts';
import {
  BOOKING_HOLD_GRACE_SETTING_KEY,
  BOOKING_STAFF_ACTIONS,
} from '../src/modules/bookings/bookings.constants.ts';
import { createHeldRoomBooking } from '../src/modules/bookings/bookings.creation.ts';
import { releaseDueHeldBookings } from '../src/modules/bookings/bookings.lifecycle.ts';
import {
  allowedBookingActions,
  isEffectiveHold,
} from '../src/modules/bookings/bookings.policy.ts';
import { createFakeBookingStore } from './support/bookings-unit-tx.ts';
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectInvalidIds,
  expectStaffSessionRequired,
  openApiStaffOnlyOperations,
  sortedKeys,
} from './support/http-contract.ts';
import { serve } from './support/http-fixture.ts';

const VALID_COOKIE = 'cafeinn_session=' + 'c'.repeat(64);
const cancelPath = (bookingId: string | number) =>
  `/api/v1/bookings/${bookingId}/cancel`;
const noShowPath = (bookingId: string | number) =>
  `/api/v1/bookings/${bookingId}/no-show`;
const CANCEL_TEMPLATE = '/api/v1/bookings/{bookingId}/cancel';
const NO_SHOW_TEMPLATE = '/api/v1/bookings/{bookingId}/no-show';

const ACTION_REFUSALS: Record<string, RegExp> = {
  400: /INVALID_INPUT/,
  401: /SESSION_REQUIRED/,
  403: /FORBIDDEN/,
  404: /BOOKING_NOT_FOUND/,
  409: /BOOKING_NOT_CANCELLABLE/,
};

test('anonymous staff booking actions require a staff session and are never cached', async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ['POST', cancelPath(7), { reason: 'Guest called to cancel' }],
    ['POST', noShowPath(7)],
  ] as const);
});

test('staff booking actions reject foreign origins before authentication', async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [
    ['POST', cancelPath(7)],
    ['POST', noShowPath(7)],
  ] as const);
});

test('staff cancellation rejects an empty, blank, oversized, or malformed reason before storage access', async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(
    base,
    'POST',
    cancelPath(7),
    [
      {},
      { reason: '' },
      { reason: '   ' },
      { reason: 'a'.repeat(256) },
      { reason: 7 },
      { reason: 'Guest called to cancel', employeeId: 3 },
    ],
    VALID_COOKIE,
  );
});

test('staff booking actions reject malformed booking identifiers before storage access', async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidIds(
    base,
    ['abc', '0', '1.5', '-3'],
    [
      {
        path: cancelPath,
        method: 'POST',
        body: { reason: 'Guest called to cancel' },
      },
      { path: noShowPath, method: 'POST' },
    ],
    { cookie: VALID_COOKIE },
  );
});

test('staff booking actions follow the exact server eligibility rules', () => {
  const now = new Date('2027-01-10T10:00:00.000Z');
  const minutesFromNow = (minutes: number) =>
    new Date(now.getTime() + minutes * 60_000);
  const hold = (
    status: 'HELD' | 'CHECKED_IN' | 'CANCELLED' | 'NO_SHOW',
    startsInMinutes: number,
  ) => ({ status, expectedCheckinAt: minutesFromNow(startsInMinutes) });

  // A future hold can be cancelled but never marked no-show yet.
  assert.deepEqual(allowedBookingActions(hold('HELD', 60), now, 45), ['CANCEL']);
  // Inside the configured grace only cancellation remains.
  assert.deepEqual(allowedBookingActions(hold('HELD', -44), now, 45), ['CANCEL']);
  // The grace elapses exactly at the deadline, so the action unlocks on the boundary.
  assert.deepEqual(allowedBookingActions(hold('HELD', -45), now, 45), [
    'CANCEL',
    'MARK_NO_SHOW',
  ]);
  assert.deepEqual(allowedBookingActions(hold('HELD', -180), now, 45), [
    'CANCEL',
    'MARK_NO_SHOW',
  ]);
  // The configured grace decides eligibility, not a hardcoded duration.
  assert.deepEqual(allowedBookingActions(hold('HELD', -44), now, 120), ['CANCEL']);
  assert.deepEqual(allowedBookingActions(hold('HELD', -120), now, 120), [
    'CANCEL',
    'MARK_NO_SHOW',
  ]);
  // Every settled or checked-in booking is owned by another flow.
  for (const status of ['CHECKED_IN', 'CANCELLED', 'NO_SHOW'] as const) {
    assert.deepEqual(allowedBookingActions(hold(status, -180), now, 45), [], status);
  }
});

test('OpenAPI documents the staff cancellation endpoint and its refusals', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();

  const operation = openApiStaffOnlyOperations(document, CANCEL_TEMPLATE, ['post']).post;

  const body = operation.requestBody;
  assert.equal(body.required, true);
  const schema = body.content['application/json'].schema;
  assert.deepEqual(sortedKeys(schema.properties), ['reason']);
  assert.deepEqual(schema.required, ['reason']);
  assert.equal(schema.properties.reason.minLength, 1);
  assert.equal(schema.properties.reason.maxLength, 255);

  const result = operation.responses['200'].content['application/json'].schema;
  assert.deepEqual(result.properties.allowedActions.items.enum, [
    ...BOOKING_STAFF_ACTIONS,
  ]);

  for (const [status, pattern] of Object.entries(ACTION_REFUSALS)) {
    assert.match(operation.responses[status].description, pattern, status);
  }
  assert.match(operation.responses['409'].description, /BOOKING_CONFLICT/);
  assert.match(operation.description, /HELD/);
  assert.match(operation.description, /BOOKING_CANCELLED/);
  assert.match(operation.description, /rooms\.manage/);
  assert.match(operation.description, /sales\.manage/);
});

test('OpenAPI documents the staff no-show endpoint and its hold-deadline refusal', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();

  const operation = openApiStaffOnlyOperations(document, NO_SHOW_TEMPLATE, ['post']).post;

  assert.equal(operation.requestBody, undefined);

  const result = operation.responses['200'].content['application/json'].schema;
  assert.equal(result.properties.status.enum.includes('NO_SHOW'), true);

  for (const [status, pattern] of Object.entries(ACTION_REFUSALS)) {
    assert.match(operation.responses[status].description, pattern, status);
  }
  assert.match(operation.responses['409'].description, /BOOKING_CONFLICT/);
  assert.match(operation.description, /hold grace/);
  assert.match(operation.description, /BOOKING_HOLD_RELEASED/);
  assert.match(operation.description, /CHECKED_IN/);
  assert.match(operation.description, /rooms\.manage/);
  assert.match(operation.description, /sales\.manage/);
});

test('releaseDueHeldBookings samples now after acquiring the booking lock unless input.now is supplied', async (context) => {
  const start = new Date('2027-01-10T10:00:00.000Z');
  const end = new Date('2027-01-10T12:00:00.000Z');
  const preLockClock = new Date(start.getTime() + 45 * MILLISECONDS_PER_MINUTE - 1_000);
  context.mock.timers.enable({ apis: ['Date'], now: preLockClock });

  const implicitStore = createFakeBookingStore({
    bookings: [
      {
        id: 11,
        roomId: 1,
        contactName: 'Late Guest',
        phone: '84900000011',
        email: null,
        channel: 'STAFF_ASSISTED',
        guestCount: 2,
        expectedCheckinAt: start,
        expectedCheckoutAt: end,
        status: 'HELD',
        createdAt: start,
      },
    ],
    onBookingLock: () => context.mock.timers.tick(2_000),
  });

  const implicitResult = await releaseDueHeldBookings(implicitStore.tx, {
    bookingIds: [11],
    actorId: 7,
  });
  assert.equal(implicitResult.length, 1);
  assert.equal(implicitResult[0]?.applied, true);
  assert.equal(implicitResult[0]?.booking.status, 'NO_SHOW');
  assert.equal(implicitStore.audits.length, 1);
  assert.equal(implicitStore.audits[0]?.action, 'BOOKING_HOLD_RELEASED');
  assert.equal(implicitStore.audits[0]?.employeeId, 7);

  context.mock.timers.setTime(preLockClock.getTime());
  const explicitStore = createFakeBookingStore({
    bookings: [
      {
        id: 12,
        roomId: 1,
        contactName: 'Sweep Guest',
        phone: '84900000012',
        email: null,
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: start,
        expectedCheckoutAt: end,
        status: 'HELD',
        createdAt: start,
      },
    ],
    onBookingLock: () => context.mock.timers.tick(2_000),
  });

  const explicitResult = await releaseDueHeldBookings(explicitStore.tx, {
    bookingIds: [12],
    now: preLockClock,
  });
  assert.equal(explicitResult.length, 1);
  assert.equal(explicitResult[0]?.applied, false);
  assert.equal(explicitResult[0]?.booking.status, 'HELD');
  assert.equal(explicitStore.audits.length, 0);
});

test('createHeldRoomBooking uses the clock after the overlap lock and finalizes only displaced holds', async (context) => {
  const displacedStart = new Date('2027-01-10T10:00:00.000Z');
  const displacedEnd = new Date('2027-01-10T12:00:00.000Z');
  const unreplacedStart = new Date('2027-01-10T08:00:00.000Z');
  const unreplacedEnd = new Date('2027-01-10T10:00:00.000Z');
  const preLockClock = new Date(
    displacedStart.getTime() + 45 * MILLISECONDS_PER_MINUTE - 1_000,
  );
  context.mock.timers.enable({ apis: ['Date'], now: preLockClock });

  const store = createFakeBookingStore({
    rooms: [
      {
        id: 1,
        code: 'R101',
        name: 'Quiet Pod',
        capacity: 4,
        hourlyRate: 60_000,
        minimumDurationMinutes: 30,
        status: 'ACTIVE',
        deletedAt: null,
      },
    ],
    bookings: [
      {
        id: 21,
        roomId: 1,
        contactName: 'Displaced Guest',
        phone: '84901234567',
        email: null,
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: displacedStart,
        expectedCheckoutAt: displacedEnd,
        status: 'HELD',
        createdAt: displacedStart,
      },
      {
        id: 22,
        roomId: 1,
        contactName: 'Unreplaced Adjacent Guest',
        phone: '84909999999',
        email: null,
        channel: 'STAFF_ASSISTED',
        guestCount: 2,
        expectedCheckinAt: unreplacedStart,
        expectedCheckoutAt: unreplacedEnd,
        status: 'HELD',
        createdAt: unreplacedStart,
      },
    ],
    onRoomLock: () => context.mock.timers.tick(500),
    onOverlapLock: () => context.mock.timers.tick(1_500),
  });

  // The hold expires between locking the room and acquiring the overlapping booking rows.
  const created = await createHeldRoomBooking(store.tx, {
    roomId: 1,
    contactName: 'Replacement Guest',
    phone: '0901234567',
    email: null,
    guestCount: 2,
    channel: 'STAFF_ASSISTED',
    interval: { start: displacedStart, end: displacedEnd },
    employeeId: 5,
  });
  assert.equal(created.booking.status, 'HELD');

  const displaced = store.bookings.find((row) => row.id === 21);
  const unreplaced = store.bookings.find((row) => row.id === 22);
  assert.equal(displaced?.status, 'NO_SHOW');
  assert.equal(unreplaced?.status, 'HELD');

  const releaseAudit = store.audits.find(
    (entry) => entry.action === 'BOOKING_HOLD_RELEASED',
  );
  assert.ok(releaseAudit);
  assert.equal(releaseAudit.employeeId, 5);
  assert.deepEqual(releaseAudit.entityKey, { id: 21 });
  assert.deepEqual(releaseAudit.details, {
    before: { status: 'HELD' },
    after: { status: 'NO_SHOW' },
    expectedCheckinAt: displacedStart.toISOString(),
    holdGraceMinutes: 45,
    holdDeadline: new Date(
      displacedStart.getTime() + 45 * MILLISECONDS_PER_MINUTE,
    ).toISOString(),
  });
  assert.equal(
    store.audits.filter((entry) => entry.action === 'BOOKING_HOLD_RELEASED').length,
    1,
  );

  // Increasing hold_grace_minutes later cannot reactivate the displaced NO_SHOW hold, while the
  // unreplaced hold on the active room still honors the new grace.
  store.settings.set(BOOKING_HOLD_GRACE_SETTING_KEY, '240');
  const postIncreaseNow = new Date();
  assert.equal(isEffectiveHold(displaced, postIncreaseNow, 240), false);
  assert.equal(isEffectiveHold(unreplaced, postIncreaseNow, 240), true);
  const postSweep = await releaseDueHeldBookings(store.tx, {
    bookingIds: [21, 22],
    now: postIncreaseNow,
  });
  assert.deepEqual(
    postSweep.map(({ booking, applied }) => [booking.id, booking.status, applied]),
    [
      [21, 'NO_SHOW', false],
      [22, 'HELD', false],
    ],
  );
});
