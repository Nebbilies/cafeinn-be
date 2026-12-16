import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { ApiError } from '../src/common/api-error.ts';
import {
  bookingCodeFor,
  bookingIdFromCode,
} from '../src/modules/bookings/bookings.constants.ts';
import {
  ROOM_BOOKING_MANAGEMENT_DURATION_MINUTES,
  ROOM_BOOKING_REQUESTS_PER_MINUTE,
} from '../src/modules/bookings/bookings.online.constants.ts';
import {
  ROOM_BOOKING_ACCESS_LABEL,
  issueRoomBookingAccess,
  verifiedRoomBookingEmail,
} from '../src/modules/bookings/bookings.online.verification.ts';
import {
  customerCancellationRefusal,
  type CustomerCancellationRefusal,
} from '../src/modules/bookings/bookings.customer.service.ts';
import {
  roomBookingCancellation,
  roomBookingManagementConfirmation,
} from '../src/modules/bookings/bookings.customer.schema.ts';
import { expectForeignOriginRejected, expectInvalidBodies } from './support/http-contract.ts';
import { serve } from './support/http-fixture.ts';

const MANAGEMENT_PATH = '/api/v1/public/room-bookings/management';
const LOOKUP_PATH = '/api/v1/public/room-bookings/lookup';
const CANCEL_PATH = '/api/v1/public/room-bookings/cancel';
const VERIFICATION_PATH = '/api/v1/public/room-bookings/verification';
const SECRET = 'r'.repeat(32);

// The public customer routes verify the signed management token with this key.
process.env.ROOM_BOOKING_SECRET = SECRET;

const validProof = {
  email: 'guest@example.test',
  challenge: '12.' + 'b'.repeat(64),
  code: '012345',
};

/** Builds a management token in the documented wire format so expiry can be exercised. */
function signedToken(claims: { email: string; expiresAt: number }, secret = SECRET) {
  const payload = Buffer.from(JSON.stringify(claims), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(JSON.stringify([ROOM_BOOKING_ACCESS_LABEL, payload]))
    .digest('hex');
  return `${payload}.${signature}`;
}

function assertAccessRequired(header: string | undefined) {
  assert.throws(
    () => verifiedRoomBookingEmail(header),
    (error) =>
      error instanceof ApiError &&
      error.status === 401 &&
      error.code === 'BOOKING_ACCESS_REQUIRED',
  );
}

test('foreign-origin customer booking management posts are rejected before any handler runs', async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [
    ['POST', MANAGEMENT_PATH],
    ['POST', LOOKUP_PATH],
    ['POST', CANCEL_PATH],
  ]);
});

test('customer booking management endpoints reject malformed bodies before storage access', async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(base, 'POST', MANAGEMENT_PATH, [
    {},
    { email: 'not-an-email', challenge: validProof.challenge, code: validProof.code },
    { challenge: validProof.challenge, code: validProof.code },
    { email: validProof.email, code: validProof.code },
    { email: validProof.email, challenge: validProof.challenge },
    // The challenge reference and the code keep the documented online booking shapes.
    { ...validProof, challenge: 'not-a-reference' },
    { ...validProof, challenge: '0.' + 'b'.repeat(64) },
    { ...validProof, code: '12345' },
    { ...validProof, code: 'abcdef' },
    { ...validProof, extra: true },
  ]);
  await expectInvalidBodies(base, 'POST', CANCEL_PATH, [
    {},
    // Exactly one selector: the derived booking code or the booking ID.
    { bookingCode: bookingCodeFor(7), bookingId: 7 },
    { bookingCode: 'DP07' },
    { bookingCode: 'DP0007' },
    { bookingCode: 'SK-000001' },
    { bookingId: 0 },
    { bookingId: 1.5 },
    { bookingCode: 'DP999999999999', extra: true },
  ], undefined, 'Bearer ' + signedToken({ email: validProof.email, expiresAt: Date.now() + 60_000 }));
});

test('customer booking management endpoints enforce per-address rate limits', async (context) => {
  const base = await serve(createApp(), context);
  const post = (path: string, body?: unknown) =>
    fetch(base + path, {
      method: 'POST',
      headers: body === undefined ? undefined : { 'content-type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });

  // An empty body fails validation after the limiter, so the budget is spent without a database.
  for (let sent = 0; sent < ROOM_BOOKING_REQUESTS_PER_MINUTE.management; sent += 1) {
    assert.equal((await post(MANAGEMENT_PATH, {})).status, 400, `management request ${sent + 1}`);
  }
  const limitedManagement = await post(MANAGEMENT_PATH, {});
  assert.equal(limitedManagement.status, 429);
  assert.equal((await limitedManagement.json()).error.code, 'RATE_LIMITED');

  // Token verification runs after the limiter and before any database read.
  for (let sent = 0; sent < ROOM_BOOKING_REQUESTS_PER_MINUTE.lookup; sent += 1) {
    assert.equal((await post(LOOKUP_PATH)).status, 401, `lookup request ${sent + 1}`);
  }
  const limitedLookup = await post(LOOKUP_PATH);
  assert.equal(limitedLookup.status, 429);
  assert.equal((await limitedLookup.json()).error.code, 'RATE_LIMITED');

  for (let sent = 0; sent < ROOM_BOOKING_REQUESTS_PER_MINUTE.cancel; sent += 1) {
    assert.equal((await post(CANCEL_PATH, {})).status, 401, `cancel request ${sent + 1}`);
  }
  const limitedCancel = await post(CANCEL_PATH, {});
  assert.equal(limitedCancel.status, 429);
  assert.equal((await limitedCancel.json()).error.code, 'RATE_LIMITED');
});

test('customer booking management endpoints reject bodies above the documented limit', async (context) => {
  const base = await serve(createApp(), context);
  for (const path of [MANAGEMENT_PATH, LOOKUP_PATH, CANCEL_PATH]) {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ note: 'a'.repeat(9 * 1024) }),
    });
    assert.equal(response.status, 413, path);
    assert.equal((await response.json()).error.code, 'REQUEST_TOO_LARGE', path);
  }
});

test('customer booking management endpoints reject missing, expired, and tampered tokens', async (context) => {
  const base = await serve(createApp(), context);
  const lookup = (authorization?: string) =>
    fetch(base + LOOKUP_PATH, {
      method: 'POST',
      headers: authorization ? { authorization } : undefined,
    });
  const cancel = (authorization?: string) =>
    fetch(base + CANCEL_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...(authorization ? { authorization } : {}) },
      body: JSON.stringify({ bookingCode: bookingCodeFor(7) }),
    });

  for (const call of [lookup, cancel]) {
    const missing = await call();
    assert.equal(missing.status, 401);
    assert.equal((await missing.json()).error.code, 'BOOKING_ACCESS_REQUIRED');

    const expired = await call(
      'Bearer ' + signedToken({ email: validProof.email, expiresAt: Date.now() - 1_000 }),
    );
    assert.equal(expired.status, 401);
    assert.equal((await expired.json()).error.code, 'BOOKING_ACCESS_REQUIRED');

    const valid = 'Bearer ' + signedToken({ email: validProof.email, expiresAt: Date.now() + 60_000 });
    const tampered = await call(valid.replace(/\.[a-f0-9]{64}$/, '.' + '0'.repeat(64)));
    assert.equal(tampered.status, 401);
    assert.equal((await tampered.json()).error.code, 'BOOKING_ACCESS_REQUIRED');
  }
});

test('management tokens are short-lived, signed, and bound to their verified email', () => {
  const access = issueRoomBookingAccess(' Guest@Example.Test ');
  assert.match(access.accessToken, /^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/);
  assert.equal(
    verifiedRoomBookingEmail(`Bearer ${access.accessToken}`),
    'guest@example.test',
  );
  const lifetime =
    Date.parse(access.expiresAt) - Date.now();
  assert.ok(lifetime > 0, 'the token is still valid when issued');
  assert.ok(
    lifetime <= ROOM_BOOKING_MANAGEMENT_DURATION_MINUTES * 60_000 + 1_000,
    'the token lifetime follows the documented duration',
  );

  assertAccessRequired(undefined);
  assertAccessRequired('Basic abc');
  assertAccessRequired(`Bearer ${access.accessToken.split('.')[0]}`);
  assertAccessRequired(`Bearer ${signedToken({ email: validProof.email, expiresAt: Date.now() - 1_000 })}`);
  assertAccessRequired(`Bearer ${signedToken({ email: validProof.email, expiresAt: Date.now() + 60_000 }, 'o'.repeat(32))}`);
  assertAccessRequired(
    `Bearer ${signedToken({ email: validProof.email, expiresAt: Date.now() + 60_000 }).replace(/\.[a-f0-9]{64}$/, '.' + '0'.repeat(64))}`,
  );
  assertAccessRequired(`Bearer ${signedToken({ expiresAt: Date.now() + 60_000 } as { email: string; expiresAt: number })}`);
});

test('customer booking management schemas accept exactly one cancellation selector', () => {
  assert.equal(
    roomBookingManagementConfirmation.parse(validProof).email,
    validProof.email,
  );
  assert.deepEqual(roomBookingCancellation.parse({ bookingCode: bookingCodeFor(7) }), {
    bookingCode: bookingCodeFor(7),
  });
  assert.deepEqual(roomBookingCancellation.parse({ bookingId: 7 }), { bookingId: 7 });
  for (const rejected of [
    {},
    { bookingCode: bookingCodeFor(7), bookingId: 7 },
    { bookingCode: 'DP0007' },
    { bookingCode: 'dp007' },
    { bookingId: 0 },
    { bookingCode: bookingCodeFor(7), note: 'extra' },
  ]) {
    assert.equal(roomBookingCancellation.safeParse(rejected).success, false, JSON.stringify(rejected));
  }
});

test('booking codes derive their booking ID only in canonical form', () => {
  assert.equal(bookingCodeFor(7), 'DP007');
  assert.equal(bookingCodeFor(123456), 'DP123456');
  assert.equal(bookingIdFromCode('DP007'), 7);
  assert.equal(bookingIdFromCode(bookingCodeFor(123456)), 123456);
  for (const rejected of ['DP07', 'DP0007', 'DP1', 'SK-000007', 'dp007', 'DP', 'DP7a']) {
    assert.equal(bookingIdFromCode(rejected), null, rejected);
  }
});

test('cancellation eligibility distinguishes checked-in, no-show, and the passed deadline', () => {
  const policy = { holdGraceMinutes: 30, cancellationDeadlineMinutes: 120 };
  const start = new Date('2027-01-10T10:00:00.000Z');
  const checkedIn = { status: 'CHECKED_IN' as const, expectedCheckinAt: start };
  const noShow = { status: 'NO_SHOW' as const, expectedCheckinAt: start };
  const held = { status: 'HELD' as const, expectedCheckinAt: start };
  const deadline = new Date(start.getTime() - 120 * 60_000);

  const refusals: [CustomerCancellationRefusal | null, CustomerCancellationRefusal | null][] = [
    // A checked-in booking is owned by the rental flow, whatever the clock says.
    [customerCancellationRefusal(checkedIn, policy, new Date(start.getTime() - 10 * 60_000)), 'CHECKED_IN'],
    [customerCancellationRefusal(noShow, policy, new Date(start.getTime() - 10 * 60_000)), 'NO_SHOW'],
    // The deadline is exclusive: the boundary instant already refuses.
    [customerCancellationRefusal(held, policy, new Date(deadline.getTime() - 1)), null],
    [customerCancellationRefusal(held, policy, deadline), 'DEADLINE_PASSED'],
    [customerCancellationRefusal(held, policy, new Date(start.getTime() - 1)), 'DEADLINE_PASSED'],
    [customerCancellationRefusal(held, policy, start), 'DEADLINE_PASSED'],
  ];
  for (const [refusal, expected] of refusals) {
    assert.equal(refusal, expected);
  }
});

test('OpenAPI documents the customer management, lookup, and cancellation endpoints', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();

  assert.ok(document.components.securitySchemes.roomBookingBearer, 'bearer scheme');

  const management = document.paths[MANAGEMENT_PATH]?.post;
  assert.ok(management, MANAGEMENT_PATH);
  assert.deepEqual(management.security, []);
  const access = management.responses['200'].content['application/json'].schema;
  for (const field of ['accessToken', 'expiresAt']) {
    assert.ok(access.properties[field], field);
  }
  for (const status of ['400', '403', '413', '429', '503']) {
    assert.ok(management.responses[status], status);
  }
  assert.match(management.responses['400'].description, /VERIFICATION_INVALID/);
  assert.match(management.responses['400'].description, /VERIFICATION_EXPIRED/);
  assert.match(management.responses['429'].description, /RATE_LIMITED/);

  const lookup = document.paths[LOOKUP_PATH]?.post;
  assert.ok(lookup, LOOKUP_PATH);
  assert.deepEqual(lookup.security, [{ roomBookingBearer: [] }]);
  const lookupOutput = lookup.responses['200'].content['application/json'].schema;
  assert.ok(lookupOutput.properties.email);
  const item = lookupOutput.properties.bookings.items;
  for (const field of ['bookingCode', 'roomCode', 'roomName', 'status', 'expectedCheckinAt', 'cancellationDeadlineAt']) {
    assert.ok(item.properties[field], field);
  }
  // Customer-facing shapes never expose the representative contact.
  for (const hidden of ['contactName', 'phone']) {
    assert.equal(item.properties[hidden], undefined, hidden);
  }
  assert.match(lookup.responses['401'].description, /BOOKING_ACCESS_REQUIRED/);
  assert.match(lookup.responses['429'].description, /RATE_LIMITED/);

  const cancel = document.paths[CANCEL_PATH]?.post;
  assert.ok(cancel, CANCEL_PATH);
  assert.deepEqual(cancel.security, [{ roomBookingBearer: [] }]);
  assert.ok(cancel.requestBody.content['application/json'].schema);
  for (const status of ['400', '401', '403', '404', '409', '413', '429']) {
    assert.ok(cancel.responses[status], status);
  }
  assert.match(cancel.responses['409'].description, /BOOKING_NOT_CANCELLABLE/);
  assert.match(cancel.responses['409'].description, /check-out/);
  assert.match(cancel.responses['409'].description, /cancellation deadline/);
  assert.match(cancel.responses['429'].description, /RATE_LIMITED/);

  // The new public routes stay behind the documented origin and rate-limit gate.
  const requestVerification = document.paths[VERIFICATION_PATH]?.post;
  assert.match(requestVerification.responses['403'].description, /ORIGIN_REJECTED/);

  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});
