import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { ApiError } from '../src/common/api-error.ts';
import type { Transaction } from '../src/database/transaction.ts';
import { authorizeAnyOf } from '../src/modules/auth/auth.service.ts';
import {
  BOOKING_STAFF_PERMISSIONS,
  ROOM_BOOKING_ESTIMATE_NOTE,
} from '../src/modules/bookings/bookings.constants.ts';
import { roomBookingView } from '../src/modules/bookings/bookings.presenter.ts';
import { staffAssistedBooking } from '../src/modules/bookings/bookings.schema.ts';
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectStaffSessionRequired,
  openApiStaffOnlyOperations,
} from './support/http-contract.ts';
import { serve } from './support/http-fixture.ts';

const VALID_COOKIE = 'cafeinn_session=' + 'c'.repeat(64);

const validBooking = {
  roomId: 3,
  contactName: 'Nguyen An',
  phone: '0901234567',
  guestCount: 2,
  date: '2027-01-10',
  startTime: '10:00',
  endTime: '11:30',
};

function staff(permissions: string[]) {
  return {
    id: 7,
    fullName: 'Sales Staff',
    status: 'ACTIVE',
    deletedAt: null,
    employeeRoles: [
      {
        role: {
          name: 'STAFF',
          rolePermissions: permissions.map((code) => ({ permission: { code } })),
        },
      },
    ],
  };
}

function fakeAuthTx(employee: ReturnType<typeof staff> | null) {
  const session = employee && {
    employeeId: employee.id,
    updatedAt: new Date(),
    expiresAt: new Date(Date.now() + 3_600_000),
    employee,
  };
  const refreshes: Date[] = [];
  const tx = {
    $queryRaw: async () => (employee ? [{ id: employee.id }] : []),
    authSession: {
      findUnique: async () => session,
      update: async ({ data }: { data: { updatedAt: Date } }) => {
        refreshes.push(data.updatedAt);
        return {};
      },
    },
  } as unknown as Transaction;
  return { tx, refreshes };
}

test('anonymous assisted booking requires a staff session and is never cached', async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ['POST', '/api/v1/bookings', validBooking],
  ] as const);
});

test('foreign-origin assisted booking is rejected before authentication and validation', async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [['POST', '/api/v1/bookings']]);
});

test('assisted booking rejects malformed contacts, guest counts, and intervals before storage access', async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(
    base,
    'POST',
    '/api/v1/bookings',
    [
      {},
      { ...validBooking, roomId: 0 },
      { ...validBooking, roomId: '3' },
      { ...validBooking, contactName: '   ' },
      { ...validBooking, contactName: 'a'.repeat(101) },
      { ...validBooking, phone: '' },
      { ...validBooking, phone: '1234' },
      { ...validBooking, email: 'not-an-email' },
      { ...validBooking, email: `${'a'.repeat(95)}@example.test` },
      { ...validBooking, guestCount: 0 },
      { ...validBooking, guestCount: 256 },
      { ...validBooking, guestCount: 1.5 },
      { ...validBooking, date: '2027-13-01' },
      { ...validBooking, date: 'not-a-date' },
      // Instants outside MySQL TIMESTAMP(3): 1970-01-01 07:00 +07:00 is below 00:00:01Z, and
      // the 2038-01-19 evening window crosses the 03:14:07.999Z ceiling.
      { ...validBooking, date: '1970-01-01', startTime: '07:00', endTime: '07:30' },
      { ...validBooking, date: '2038-01-19', startTime: '10:00', endTime: '11:00' },
      // Outside the 07:00-23:00 opening day.
      { ...validBooking, startTime: '06:30', endTime: '07:30' },
      { ...validBooking, startTime: '22:30', endTime: '23:30' },
      // Off the half-hour grid.
      { ...validBooking, startTime: '10:15' },
      { ...validBooking, endTime: '11:20' },
      // Empty, reversed, and half-supplied intervals.
      { ...validBooking, startTime: '11:00', endTime: '11:00' },
      { ...validBooking, startTime: '11:00', endTime: '10:00' },
      { ...validBooking, endTime: undefined },
      { ...validBooking, startTime: undefined },
      { ...validBooking, extra: true },
    ],
    VALID_COOKIE,
  );
});

test('assisted booking permissions are any-of rooms.manage or sales.manage', async () => {
  assert.deepEqual(BOOKING_STAFF_PERMISSIONS, ['rooms.manage', 'sales.manage']);
  for (const granted of BOOKING_STAFF_PERMISSIONS) {
    const { tx, refreshes } = fakeAuthTx(staff(['menu.status', granted]));
    const identity = await authorizeAnyOf(tx, 'a'.repeat(64), BOOKING_STAFF_PERMISSIONS);
    assert.equal(identity.id, 7);
    assert.equal(refreshes.length, 1, granted);
  }

  const denied = fakeAuthTx(staff(['menu.status', 'tables.manage']));
  await assert.rejects(
    () => authorizeAnyOf(denied.tx, 'a'.repeat(64), BOOKING_STAFF_PERMISSIONS),
    (error) =>
      error instanceof ApiError && error.status === 403 && error.code === 'FORBIDDEN',
  );
  assert.deepEqual(denied.refreshes, []);
});

test('assisted booking schema normalises the contact and keeps the interval inside opening hours', () => {
  const parsed = staffAssistedBooking.parse({
    ...validBooking,
    email: '  Guest@Example.Test ',
  });
  assert.equal(parsed.email, 'guest@example.test');
  assert.equal(parsed.phone, '0901234567');
  assert.equal(
    staffAssistedBooking.parse({ ...validBooking, phone: '(+84) 90.123-4567' }).phone,
    '(+84) 90.123-4567',
  );
  assert.equal(staffAssistedBooking.parse(validBooking).email, undefined);
  assert.equal(staffAssistedBooking.parse({ ...validBooking, email: null }).email, null);

  // The opening day is half-open [07:00, 23:00) and every boundary must sit on the grid.
  assert.equal(
    staffAssistedBooking.safeParse({ ...validBooking, startTime: '07:00', endTime: '23:00' }).success,
    true,
  );
  for (const interval of [
    { startTime: '06:30', endTime: '07:30' },
    { startTime: '22:30', endTime: '23:30' },
    { startTime: '10:15', endTime: '11:15' },
    { startTime: '11:00', endTime: '10:30' },
  ]) {
    assert.equal(
      staffAssistedBooking.safeParse({ ...validBooking, ...interval }).success,
      false,
      JSON.stringify(interval),
    );
  }

  // MySQL TIMESTAMP(3) bounds apply to both converted instants: 2038-01-19 09:00-10:00 +07:00
  // ends at 03:00Z and stays valid, while the 1970 floor and any instant past 03:14:07.999Z fail.
  assert.equal(
    staffAssistedBooking.safeParse({
      ...validBooking,
      date: '2038-01-19',
      startTime: '09:00',
      endTime: '10:00',
    }).success,
    true,
  );
  for (const outOfRange of [
    { date: '1970-01-01', startTime: '07:00', endTime: '07:30' },
    { date: '2038-01-19', startTime: '10:00', endTime: '10:30' },
    { date: '2038-01-19', startTime: '09:30', endTime: '10:30' },
  ]) {
    assert.equal(
      staffAssistedBooking.safeParse({ ...validBooking, ...outOfRange }).success,
      false,
      JSON.stringify(outOfRange),
    );
  }
});

test('assisted booking response exposes a derived booking code and a labelled estimate', () => {
  const createdAt = new Date('2027-01-02T03:00:00.000Z');
  const view = roomBookingView(
    {
      booking: {
        id: 12,
        roomId: 3,
        contactName: 'Nguyen An',
        phone: '84901234567',
        email: null,
        guestCount: 2,
        channel: 'STAFF_ASSISTED',
        status: 'HELD',
        expectedCheckinAt: new Date('2027-01-10T03:00:00.000Z'),
        expectedCheckoutAt: new Date('2027-01-10T04:30:00.000Z'),
        createdAt,
      },
      room: { id: 3, code: 'R101', name: 'Quiet Pod' },
      estimate: {
        amount: 90_000,
        billableMinutes: 90,
        roundingMinutes: 15,
        minimumDurationMinutes: 60,
        estimated: true,
      },
      policy: { holdGraceMinutes: 45, cancellationDeadlineMinutes: 120 },
    },
    { now: new Date('2027-01-09T03:00:00.000Z'), holdGraceMinutes: 45 },
  );

  assert.deepEqual(Object.keys(view).sort((left, right) => left.localeCompare(right)), [
    'allowedActions',
    'bookingCode',
    'channel',
    'checkInBlocker',
    'contactName',
    'createdAt',
    'email',
    'estimate',
    'estimateNote',
    'expectedCheckinAt',
    'expectedCheckoutAt',
    'guestCount',
    'id',
    'phone',
    'rental',
    'roomCode',
    'roomId',
    'roomName',
    'status',
  ]);
  assert.equal(view.bookingCode, 'DP012');
  assert.equal(view.status, 'HELD');
  assert.equal(view.channel, 'STAFF_ASSISTED');
  assert.equal(view.email, null);
  assert.equal(view.createdAt, createdAt.toISOString());
  assert.equal(view.estimate.estimated, true);
  assert.equal(view.estimate.minimumDurationMinutes, 60);
  assert.equal(view.estimateNote, ROOM_BOOKING_ESTIMATE_NOTE);
  // The estimate is advisory: the response never claims a locked price.
  assert.doesNotMatch(JSON.stringify(view), /finalAmount|lockedPrice|totalDue/);
});

test('OpenAPI documents the staff assisted booking endpoint and its error codes', async (context) => {
  const base = await serve(createApp(), context);
  const docsResponse = await fetch(`${base}/api-docs.json`);
  assert.equal(docsResponse.status, 200);
  const document = await docsResponse.json();

  const path = '/api/v1/bookings';
  const detail = openApiStaffOnlyOperations(document, path, ['post']);
  const operation = detail.post;
  assert.match(operation.description, /rooms\.manage/);
  assert.match(operation.description, /sales\.manage/);

  const requestSchema =
    operation.requestBody.content['application/json'].schema;
  assert.deepEqual(Object.keys(requestSchema.properties), [
    'roomId',
    'contactName',
    'phone',
    'email',
    'guestCount',
    'date',
    'startTime',
    'endTime',
  ]);
  assert.deepEqual(
    (requestSchema.required as string[]).sort((left, right) => left.localeCompare(right)),
    [
    'contactName',
    'date',
    'endTime',
    'guestCount',
    'phone',
    'roomId',
    'startTime',
  ]);

  const created =
    operation.responses['201'].content['application/json'].schema;
  for (const field of ['bookingCode', 'estimate', 'status', 'channel']) {
    assert.ok(created.properties[field], field);
  }
  assert.equal(created.properties.estimate.properties.estimated.type, 'boolean');

  const conflictWords: Record<string, RegExp> = {
    400: /INVALID_INPUT/,
    401: /SESSION_REQUIRED/,
    403: /FORBIDDEN/,
    404: /ROOM_NOT_FOUND/,
    409: /BOOKING_SLOT_TAKEN.*CUSTOMER_BOOKING_CONFLICT|CUSTOMER_BOOKING_CONFLICT.*BOOKING_SLOT_TAKEN/,
    422: /ROOM_UNAVAILABLE/,
  };
  for (const [status, pattern] of Object.entries(conflictWords)) {
    assert.match(operation.responses[status].description, pattern, status);
  }
  assert.match(operation.responses['409'].description, /ROOM_CAPACITY_EXCEEDED/);

  const uiResponse = await fetch(`${base}/api-docs/`);
  assert.equal(uiResponse.status, 200);
});
