import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { BOOKING_STAFF_ACTIONS } from '../src/modules/bookings/bookings.constants.ts';
import { allowedBookingActions } from '../src/modules/bookings/bookings.policy.ts';
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectStaffSessionRequired,
  openApiStaffOnlyOperations,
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

function sortedKeys(value: object) {
  return Object.keys(value).sort((left, right) => left.localeCompare(right));
}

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
  await Promise.all(
    ['abc', '0', '1.5', '-3'].flatMap((id) =>
      [
        ['POST', cancelPath(id), { reason: 'Guest called to cancel' }],
        ['POST', noShowPath(id), undefined],
      ].map(async ([method, path, body]) => {
        const response = await fetch(base + String(path), {
          method: String(method),
          headers: {
            cookie: VALID_COOKIE,
            ...(body === undefined ? {} : { 'content-type': 'application/json' }),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
        });
        assert.equal(response.status, 400, String(path));
        assert.equal((await response.json()).error.code, 'INVALID_INPUT', String(path));
      }),
    ),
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
  assert.match(operation.description, /hold grace/);
  assert.match(operation.description, /BOOKING_HOLD_RELEASED/);
  assert.match(operation.description, /CHECKED_IN/);
  assert.match(operation.description, /rooms\.manage/);
  assert.match(operation.description, /sales\.manage/);
});
