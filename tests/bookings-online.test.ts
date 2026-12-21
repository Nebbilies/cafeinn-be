import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { vietnamDate } from '../src/common/utils/time-interval.ts';
import { DEFAULT_ROOM_BOOKING_HORIZON_DAYS } from '../src/config/env.ts';
import { ROOM_BOOKING_ESTIMATE_NOTE } from '../src/modules/bookings/bookings.constants.ts';
import { addVietnamDays } from '../src/modules/rooms/rooms-calendar.ts';
import {
  ROOM_BOOKING_HASH_PREFIX,
  ROOM_BOOKING_OTP_DIGITS,
  ROOM_BOOKING_REQUESTS_PER_MINUTE,
} from '../src/modules/bookings/bookings.online.constants.ts';
import {
  onlineRoomBooking,
  roomBookingChallengeRequest,
} from '../src/modules/bookings/bookings.online.schema.ts';
import { sendRoomBookingConfirmation } from '../src/modules/bookings/bookings.online.service.ts';
import { onlineRoomBookingView } from '../src/modules/bookings/bookings.presenter.ts';
import {
  generateRoomBookingCode,
  roomBookingChallengeId,
  roomBookingChallengeReference,
  roomBookingCodeMatches,
  storedRoomBookingCodeHash,
} from '../src/modules/bookings/bookings.online.verification.ts';
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectPayloadTooLarge,
  expectRateLimited,
  sendJsonPost,
  sortedKeys,
} from './support/http-contract.ts';
import { serve } from './support/http-fixture.ts';

const CHALLENGE_PATH = '/api/v1/public/room-bookings/verification';
const CREATE_PATH = '/api/v1/public/room-bookings';
const SECRET = 'r'.repeat(32);

const policy = { holdGraceMinutes: 30, cancellationDeadlineMinutes: 120 };

const validBooking = {
  roomId: 3,
  contactName: 'Nguyen An',
  phone: '0901234567',
  email: 'guest@example.test',
  guestCount: 2,
  date: '2027-01-10',
  startTime: '10:00',
  endTime: '11:30',
  challenge: '12.' + 'b'.repeat(64),
  code: '012345',
};

const created = {
  booking: {
    id: 12,
    roomId: 3,
    contactName: 'Nguyen An',
    phone: '84901234567',
    email: 'guest@example.test',
    channel: 'ONLINE' as const,
    guestCount: 2,
    status: 'HELD' as const,
    expectedCheckinAt: new Date('2027-01-10T03:00:00.000Z'),
    expectedCheckoutAt: new Date('2027-01-10T04:30:00.000Z'),
    createdAt: new Date('2027-01-02T03:00:00.000Z'),
  },
  room: { id: 3, code: 'R101', name: 'Quiet Pod' },
  estimate: {
    amount: 90_000,
    billableMinutes: 90,
    roundingMinutes: 15,
    minimumDurationMinutes: 60,
    estimated: true as const,
  },
  policy,
};

test('foreign-origin public room booking and verification posts are rejected before any handler runs', async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [
    ['POST', CREATE_PATH],
    ['POST', CHALLENGE_PATH],
  ]);
});

test('public room booking and verification reject malformed bodies before storage access', async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(base, 'POST', CHALLENGE_PATH, [
    {},
    { email: 'not-an-email' },
    { email: `${'a'.repeat(95)}@example.test` },
    { email: '   ' },
    { email: 'guest@example.test', extra: true },
  ]);
  await expectInvalidBodies(base, 'POST', CREATE_PATH, [
    {},
    { ...validBooking, roomId: 0 },
    { ...validBooking, contactName: '   ' },
    { ...validBooking, phone: '1234' },
    { ...validBooking, email: undefined },
    { ...validBooking, email: null },
    { ...validBooking, email: 'not-an-email' },
    { ...validBooking, guestCount: 0 },
    { ...validBooking, guestCount: 256 },
    { ...validBooking, guestCount: 1.5 },
    // The requested interval still has to be a real half-hour window of the opening day.
    { ...validBooking, startTime: '06:30' },
    { ...validBooking, startTime: '11:00', endTime: '11:00' },
    { ...validBooking, startTime: '10:15' },
    { ...validBooking, date: '2027-13-01' },
    // Instants outside MySQL TIMESTAMP(3) bounds fail as invalid input.
    { ...validBooking, date: '1970-01-01', startTime: '07:00', endTime: '08:00' },
    { ...validBooking, date: '2038-01-19', startTime: '10:00', endTime: '11:00' },
    // The verification proof is required and has the documented shape.
    { ...validBooking, challenge: undefined },
    { ...validBooking, challenge: 'not-a-reference' },
    { ...validBooking, code: undefined },
    { ...validBooking, code: '12345' },
    { ...validBooking, code: 'abcdef' },
    { ...validBooking, extra: true },
  ]);
});

test('public room booking and verification enforce per-address rate limits', async (context) => {
  const base = await serve(createApp(), context);
  // An empty body fails validation after the rate limiter, so the budget is spent without a
  // database or mail dependency.
  await expectRateLimited(
    'challenge',
    ROOM_BOOKING_REQUESTS_PER_MINUTE.challenge,
    () => sendJsonPost(base, CHALLENGE_PATH, {}),
  );
  await expectRateLimited(
    'create',
    ROOM_BOOKING_REQUESTS_PER_MINUTE.create,
    () => sendJsonPost(base, CREATE_PATH, {}),
  );
});

test('challenge requests answer 503 when the room booking verification key is missing', async (context) => {
  const base = await serve(createApp(), context);
  const previous = process.env.ROOM_BOOKING_SECRET;
  delete process.env.ROOM_BOOKING_SECRET;
  try {
    const response = await fetch(base + CHALLENGE_PATH, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ email: 'guest@example.test' }),
    });
    assert.equal(response.status, 503);
    assert.equal(
      (await response.json()).error.code,
      'ROOM_BOOKING_VERIFICATION_UNAVAILABLE',
    );
  } finally {
    if (previous !== undefined) process.env.ROOM_BOOKING_SECRET = previous;
  }
});

test('online room booking rejects dates past the advertised last bookable day', async (context) => {
  const today = vietnamDate(new Date());
  const base = await serve(createApp(), context);
  await expectInvalidBodies(base, 'POST', CREATE_PATH, [
    { ...validBooking, date: addVietnamDays(today, DEFAULT_ROOM_BOOKING_HORIZON_DAYS) },
  ]);

  // The configured horizon moves the last bookable day: with one day only today is accepted,
  // so tomorrow is refused before storage is accessed.
  const shortHorizon = await serve(createApp({ roomBookingHorizonDays: 1 }), context);
  await expectInvalidBodies(shortHorizon, 'POST', CREATE_PATH, [
    { ...validBooking, date: addVietnamDays(today, 1) },
  ]);
});

test('public room booking rejects a body above the documented limit', async (context) => {
  const base = await serve(createApp(), context);
  await expectPayloadTooLarge(base, [CREATE_PATH, CHALLENGE_PATH]);
});

test('room booking challenges are signed, tamper-evident, and bound to their own domain', () => {
  const reference = roomBookingChallengeReference(SECRET, 42);
  assert.match(reference, /^42\.[a-f0-9]{64}$/);
  assert.equal(roomBookingChallengeId(SECRET, reference), 42);
  // A different key, a tampered signature, and a malformed reference never resolve a row.
  assert.equal(roomBookingChallengeId('o'.repeat(32), reference), null);
  assert.equal(roomBookingChallengeId(SECRET, '42.' + '0'.repeat(64)), null);
  assert.equal(roomBookingChallengeId(SECRET, '7.' + reference.split('.')[1]), null);
  assert.equal(roomBookingChallengeId(SECRET, 'not-a-reference'), null);
  assert.equal(roomBookingChallengeId(SECRET, '0.' + 'a'.repeat(64)), null);
});

test('room booking code hashes carry a room domain tag and match only their own email and code', () => {
  const stored = storedRoomBookingCodeHash(SECRET, ' Guest@Example.Test ', '012345');
  assert.ok(stored.startsWith(ROOM_BOOKING_HASH_PREFIX));
  // The untagged 64-hex digest shape belongs to the event booking flow, so a room row can never
  // be mistaken for one, and the event flow's digest comparison can never accept this value.
  assert.match(stored.slice(ROOM_BOOKING_HASH_PREFIX.length), /^[a-f0-9]{64}$/);
  assert.equal(stored.length, ROOM_BOOKING_HASH_PREFIX.length + 64);

  assert.equal(roomBookingCodeMatches(stored, SECRET, 'guest@example.test', '012345'), true);
  assert.equal(roomBookingCodeMatches(stored, SECRET, 'other@example.test', '012345'), false);
  assert.equal(roomBookingCodeMatches(stored, SECRET, 'guest@example.test', '012346'), false);
  assert.equal(roomBookingCodeMatches(stored, 'o'.repeat(32), 'guest@example.test', '012345'), false);
  assert.equal(roomBookingCodeMatches('a'.repeat(64), SECRET, 'guest@example.test', '012345'), false);
});

test('generated room booking codes are six digits', () => {
  const pattern = new RegExp(`^\\d{${ROOM_BOOKING_OTP_DIGITS}}$`);
  for (let generated = 0; generated < 50; generated += 1) {
    assert.match(generateRoomBookingCode(), pattern);
  }
});

test('online room booking schema requires a verified email and a six-digit code', () => {
  const parsed = onlineRoomBooking.parse(validBooking);
  assert.equal(parsed.email, 'guest@example.test');
  assert.equal(parsed.code, '012345');
  // The representative email is stored lower-cased and without surrounding spaces.
  assert.equal(
    onlineRoomBooking.parse({ ...validBooking, email: ' Guest@Example.Test ' }).email,
    'guest@example.test',
  );
  assert.equal(
    roomBookingChallengeRequest.parse({ email: ' Guest@Example.Test ' }).email,
    'guest@example.test',
  );
  assert.equal(onlineRoomBooking.safeParse({ ...validBooking, code: '1234567' }).success, false);
  assert.equal(
    onlineRoomBooking.safeParse({ ...validBooking, challenge: 'a'.repeat(200) }).success,
    false,
  );
  // The online input inherits the MySQL TIMESTAMP(3) bounds from the assisted interval schema.
  assert.equal(
    onlineRoomBooking.safeParse({
      ...validBooking,
      date: '2038-01-19',
      startTime: '10:00',
      endTime: '11:00',
    }).success,
    false,
  );
});

test('a failed confirmation send reports FAILED, logs the refusal, and never throws', async () => {
  const warnings: { details: unknown; message: string }[] = [];
  const logger = {
    warn: (details: unknown, message?: string) => {
      warnings.push({ details, message: message ?? '' });
    },
  };
  const deliveryStatus = await sendRoomBookingConfirmation(
    { created, email: 'guest@example.test', policy },
    async () => {
      throw Object.assign(new Error('Test SMTP refusal'), { code: 'ECONNREFUSED' });
    },
    logger,
  );
  assert.equal(deliveryStatus, 'FAILED');
  assert.equal(warnings.length, 1);
  assert.match(warnings[0].message, /Unable to send/);
  assert.deepEqual((warnings[0].details as { error: unknown }).error, { code: 'ECONNREFUSED' });
  assert.equal((warnings[0].details as { bookingId: number }).bookingId, 12);
});

test('a successful confirmation send reports SENT and shows the booking conditions', async () => {
  const mails: { to: string; subject: string; text: string }[] = [];
  const deliveryStatus = await sendRoomBookingConfirmation(
    { created, email: 'guest@example.test', policy },
    async (mail) => {
      mails.push(mail);
    },
  );
  assert.equal(deliveryStatus, 'SENT');
  assert.equal(mails.length, 1);
  assert.equal(mails[0].to, 'guest@example.test');
  assert.match(mails[0].subject, /DP012/);
  assert.match(mails[0].text, /DP012/);
  // The customer sees the hold grace and cancellation deadline that applied at booking time.
  assert.match(mails[0].text, /30/);
  assert.match(mails[0].text, /120/);
  assert.equal(ROOM_BOOKING_ESTIMATE_NOTE.length > 0, true);
});

test('the online booking receipt omits the representative contact and staff actions', () => {
  const view = onlineRoomBookingView(created, policy);
  assert.deepEqual(sortedKeys(view), [
    'bookingCode',
    'cancellationDeadlineAt',
    'channel',
    'checkInBlocker',
    'createdAt',
    'estimate',
    'estimateNote',
    'expectedCheckinAt',
    'expectedCheckoutAt',
    'guestCount',
    'id',
    'rental',
    'roomCode',
    'roomId',
    'roomName',
    'status',
  ]);
  for (const hidden of ['contactName', 'phone', 'email', 'allowedActions']) {
    assert.equal(hidden in view, false, hidden);
  }
  assert.equal(view.channel, 'ONLINE');
  assert.equal(view.bookingCode, 'DP012');
  assert.equal(
    view.cancellationDeadlineAt,
    new Date('2027-01-10T01:00:00.000Z').toISOString(),
  );
});

test('OpenAPI documents the public room booking and verification endpoints with rate limits', async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();

  const challenge = document.paths[CHALLENGE_PATH]?.post;
  assert.ok(challenge, CHALLENGE_PATH);
  assert.deepEqual(challenge.security, []);
  const challengeOutput = challenge.responses['202'].content['application/json'].schema;
  for (const field of ['challenge', 'expiresAt', 'conditions']) {
    assert.ok(challengeOutput.properties[field], field);
  }
  for (const field of ['holdGraceMinutes', 'cancellationDeadlineMinutes']) {
    assert.ok(challengeOutput.properties.conditions.properties[field], field);
  }
  assert.match(challenge.responses['429'].description, /RATE_LIMITED/);
  assert.match(challenge.responses['403'].description, /ORIGIN_REJECTED/);

  const create = document.paths[CREATE_PATH]?.post;
  assert.ok(create, CREATE_PATH);
  assert.deepEqual(create.security, []);
  const receipt = create.responses['201'].content['application/json'].schema;
  for (const field of ['booking', 'deliveryStatus']) {
    assert.ok(receipt.properties[field], field);
  }
  assert.deepEqual(receipt.properties.deliveryStatus.enum, ['SENT', 'FAILED']);
  const receiptBooking = receipt.properties.booking.properties;
  for (const field of [
    'bookingCode',
    'roomId',
    'status',
    'cancellationDeadlineAt',
    'channel',
    'estimate',
    'estimateNote',
  ]) {
    assert.ok(receiptBooking[field], field);
  }
  assert.equal(receiptBooking.channel.type, 'string');
  // The public receipt is the customer view: no representative contact and no staff actions.
  for (const hidden of ['contactName', 'phone', 'email', 'allowedActions']) {
    assert.equal(receiptBooking[hidden], undefined, hidden);
  }
  assert.match(create.responses['400'].description, /VERIFICATION_INVALID/);
  assert.match(create.responses['400'].description, /VERIFICATION_EXPIRED/);
  assert.match(create.responses['400'].description, /last bookable day/);
  assert.match(create.responses['429'].description, /RATE_LIMITED/);
  assert.ok(create.responses['413']);
  assert.ok(create.responses['503']);

  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});
