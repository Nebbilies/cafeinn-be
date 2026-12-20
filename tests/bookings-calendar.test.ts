import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import {
  BOOKING_CODE_PATTERN,
  ROOM_BOOKING_STATUSES,
} from '../src/modules/bookings/bookings.constants.ts';
import { roomBookingCalendarView } from '../src/modules/bookings/bookings.presenter.ts';
import {
  expectInvalidIds,
  expectInvalidQueries,
  expectStaffSessionRequired,
  openApiParameters,
  openApiStaffOnlyOperations,
  sortedKeys,
} from './support/http-contract.ts';
import { serve } from './support/http-fixture.ts';

const LIST_PATH = '/api/v1/bookings';
const DETAIL_PATH = '/api/v1/bookings/{bookingId}';
const VALID_COOKIE = 'cafeinn_session=' + 'c'.repeat(64);

const CALENDAR_ITEM_PROPERTIES = [
  'allowedActions',
  'bookingCode',
  'channel',
  'checkInBlocker',
  'contactName',
  'createdAt',
  'email',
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
];

const LIST_PARAMETER_NAMES = [
  'fromDate',
  'page',
  'pageSize',
  'roomId',
  'search',
  'sort',
  'status',
  'toDate',
];

test('anonymous staff calendar reads require a staff session and are never cached', async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ['GET', LIST_PATH],
    ['GET', `/api/v1/bookings/7`],
  ] as const);
});

test('staff calendar rejects malformed list queries and booking identifiers before storage access', async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidQueries(
    base,
    LIST_PATH,
    [
      'page=0',
      'pageSize=0',
      'pageSize=51',
      'page=2147483647&pageSize=50',
      'page=abc',
      'roomId=0',
      'roomId=abc',
      'roomId=1.5',
      'status=CONFIRMED',
      'status=held',
      'fromDate=not-a-date',
      'fromDate=2027-02-30',
      'toDate=not-a-date',
      'fromDate=2027-03-02&toDate=2027-03-01',
      'search=one&search=two',
      'search=' + 'x'.repeat(101),
      'sort=unknown',
      'sort=start-asc&sort=code-desc',
      'unknown=1',
    ],
    VALID_COOKIE,
  );

  await expectInvalidIds(
    base,
    ['abc', '0', '1.5', '-3'],
    [{ path: (id) => `/api/v1/bookings/${id}` }],
    { cookie: VALID_COOKIE },
  );
});

test('well-formed staff calendar reads pass validation and reach storage', async (context) => {
  const base = await serve(createApp(), context);

  const list = await fetch(
    `${base}${LIST_PATH}?page=1&pageSize=10&roomId=3&status=HELD&fromDate=2027-01-10&toDate=2027-01-12`,
    { headers: { cookie: VALID_COOKIE } },
  );
  assert.notEqual(list.status, 400);
  assert.notEqual((await list.json()).error?.code, 'INVALID_INPUT');

  // A range boundary alone is enough: both dates are optional and independent.
  const openRange = await fetch(`${base}${LIST_PATH}?fromDate=2027-01-10`, {
    headers: { cookie: VALID_COOKIE },
  });
  assert.notEqual(openRange.status, 400);
  assert.notEqual((await openRange.json()).error?.code, 'INVALID_INPUT');

  const detail = await fetch(`${base}/api/v1/bookings/3`, {
    headers: { cookie: VALID_COOKIE },
  });
  assert.notEqual(detail.status, 400);
  assert.notEqual((await detail.json()).error?.code, 'INVALID_INPUT');
});

test('the staff calendar item derives the booking code and keeps the representative contact', () => {
  const view = roomBookingCalendarView(
    {
      id: 12,
      roomId: 3,
      contactName: 'Nguyen An',
      phone: '84901234567',
      email: 'guest@example.test',
      channel: 'STAFF_ASSISTED',
      guestCount: 2,
      status: 'HELD',
      expectedCheckinAt: new Date('2027-01-10T03:00:00.000Z'),
      expectedCheckoutAt: new Date('2027-01-10T04:30:00.000Z'),
      createdAt: new Date('2027-01-02T03:00:00.000Z'),
      room: { code: 'R101', name: 'Quiet Pod' },
    },
    { now: new Date('2027-01-09T03:00:00.000Z'), holdGraceMinutes: 45 },
  );

  assert.deepEqual(sortedKeys(view), CALENDAR_ITEM_PROPERTIES);
  assert.equal(view.bookingCode, 'DP012');
  assert.deepEqual(view.allowedActions, ['CANCEL']);
  assert.equal(view.contactName, 'Nguyen An');
  assert.equal(view.phone, '84901234567');
  assert.equal(view.email, 'guest@example.test');
  assert.equal(view.roomCode, 'R101');
  assert.equal(view.roomName, 'Quiet Pod');
  assert.equal(view.expectedCheckinAt, '2027-01-10T03:00:00.000Z');
  assert.equal(view.expectedCheckoutAt, '2027-01-10T04:30:00.000Z');
  assert.equal(view.createdAt, '2027-01-02T03:00:00.000Z');
});

test('OpenAPI documents the staff calendar list with filters, contacts, and pagination', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();

  const detail = openApiStaffOnlyOperations(document, LIST_PATH, ['get']);
  const operation = detail.get;

  const parameters = openApiParameters(operation);
  assert.deepEqual(sortedKeys(parameters), LIST_PARAMETER_NAMES);
  assert.equal(parameters.page?.default, 1);
  assert.equal(parameters.pageSize?.default, 10);
  assert.equal(parameters.pageSize?.maximum, 50);
  assert.equal(parameters.roomId?.type, 'integer');
  assert.equal(parameters.roomId?.minimum, 1);
  assert.equal(parameters.search?.maxLength, 100);
  assert.equal(parameters.sort?.default, 'start-asc');
  assert.deepEqual(parameters.sort?.enum, ['start-asc', 'start-desc', 'code-asc', 'code-desc']);
  assert.equal(parameters.fromDate?.format, 'date');
  assert.equal(parameters.toDate?.format, 'date');
  assert.deepEqual(parameters.status?.enum, [...ROOM_BOOKING_STATUSES]);

  const page = operation.responses['200'].content['application/json'].schema;
  assert.deepEqual(sortedKeys(page.properties), ['items', 'pagination']);
  assert.deepEqual(sortedKeys(page.properties.items.items.properties), CALENDAR_ITEM_PROPERTIES);
  assert.equal(
    page.properties.items.items.properties.bookingCode.pattern,
    BOOKING_CODE_PATTERN.source,
  );
  assert.deepEqual(page.properties.pagination.required, [
    'page',
    'pageSize',
    'totalItems',
    'totalPages',
  ]);

  const listErrors: Record<string, RegExp> = {
    400: /INVALID_INPUT/,
    401: /SESSION_REQUIRED/,
    403: /FORBIDDEN/,
    500: /BOOKING_POLICY_INVALID/,
  };
  for (const [status, pattern] of Object.entries(listErrors)) {
    assert.match(operation.responses[status].description, pattern, status);
  }
  assert.match(operation.description, /rooms\.manage/);
  assert.match(operation.description, /sales\.manage/);
});

test('OpenAPI documents the staff calendar detail and its missing-booking code', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();

  const detail = openApiStaffOnlyOperations(document, DETAIL_PATH, ['get']);
  const operation = detail.get;

  const [parameter] = operation.parameters;
  assert.equal(parameter.name, 'bookingId');
  assert.equal(parameter.in, 'path');
  assert.equal(parameter.required, true);
  assert.equal(parameter.schema.type, 'integer');

  const item = operation.responses['200'].content['application/json'].schema;
  assert.deepEqual(sortedKeys(item.properties), CALENDAR_ITEM_PROPERTIES);
  assert.match(operation.responses['404'].description, /BOOKING_NOT_FOUND/);
  assert.match(operation.responses['401'].description, /SESSION_REQUIRED/);
  assert.match(operation.responses['403'].description, /FORBIDDEN/);
  assert.match(operation.responses['500'].description, /BOOKING_POLICY_INVALID/);

  const uiResponse = await fetch(`${base}/api-docs/`);
  assert.equal(uiResponse.status, 200);
});
