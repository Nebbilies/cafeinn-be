import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import {
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_MINUTE,
  VIETNAM_OFFSET,
} from '../src/common/constants/time.constants.ts';
import { vietnamDate } from '../src/common/utils/time-interval.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import {
  BOOKING_CANCELLATION_DEADLINE_SETTING_KEY,
  BOOKING_HOLD_GRACE_SETTING_KEY,
  bookingCodeFor,
} from '../src/modules/bookings/bookings.constants.ts';
import { ROOM_BOOKING_ACCESS_LABEL } from '../src/modules/bookings/bookings.online.verification.ts';
import type { RoomBookingStatusValue } from '../src/modules/bookings/bookings.constants.ts';
import { serve } from './support/http-fixture.ts';
import { roomsTestDatabaseUrl } from './support/rooms-test-database.ts';

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const target = roomsTestDatabaseUrl(process.env.ROOMS_TEST_DATABASE_URL);
process.env.DATABASE_URL = target;
const TEST_SECRET = 'room-booking-customer-integration-test-key';
process.env.ROOM_BOOKING_SECRET = TEST_SECRET;

const MANAGEMENT_PATH = '/api/v1/public/room-bookings/management';
const LOOKUP_PATH = '/api/v1/public/room-bookings/lookup';
const CANCEL_PATH = '/api/v1/public/room-bookings/cancel';
const VERIFICATION_PATH = '/api/v1/public/room-bookings/verification';
const CREATE_PATH = '/api/v1/public/room-bookings';

/** Half-hour grid boundary of an Asia/Ho_Chi_Minh calendar date, as an instant. */
function vietnamInstant(date: string, time: string) {
  return new Date(`${date}T${time}:00${VIETNAM_OFFSET}`);
}

/** Builds a management token in the documented wire format so expiry can be exercised. */
function signedToken(email: string, expiresAt: number, secret = TEST_SECRET) {
  const payload = Buffer.from(JSON.stringify({ email, expiresAt }), 'utf8').toString('base64url');
  const signature = createHmac('sha256', secret)
    .update(JSON.stringify([ROOM_BOOKING_ACCESS_LABEL, payload]))
    .digest('hex');
  return `${payload}.${signature}`;
}

test('customer lookup and self-cancellation on isolated MySQL', async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);

  assert.equal(await db.roomBooking.count(), 0, 'Integration target must be freshly migrated and empty');
  assert.equal(await db.verificationCode.count(), 0);
  assert.equal(await db.auditLog.count(), 0);

  await db.systemSetting.create({
    data: { key: BOOKING_HOLD_GRACE_SETTING_KEY, value: '30' },
  });
  await db.systemSetting.create({
    data: { key: BOOKING_CANCELLATION_DEADLINE_SETTING_KEY, value: '120' },
  });

  const createRoom = (code: string) =>
    db.studyRoom.create({
      data: {
        code,
        name: `Room ${code}`,
        capacity: 4,
        hourlyRate: 60_000,
        minimumDurationMinutes: 30,
        status: 'ACTIVE',
      },
    });
  const roomMain = await createRoom('R601');
  const roomOther = await createRoom('R602');

  const mails: { to: string; subject: string; text: string }[] = [];
  const base = await serve(
    createApp({
      trustedProxyIp: '127.0.0.1',
      bookingMailer: async (mail) => {
        mails.push(mail);
      },
    }),
    context,
  );

  const senderAddresses = new Map<string, string>();
  let proxyAddress = 1;

  function addressFor(email: string) {
    let address = senderAddresses.get(email);
    if (address === undefined) {
      address = `203.0.113.${proxyAddress++}`;
      senderAddresses.set(email, address);
    }
    return address;
  }

  async function post(
    path: string,
    body: unknown,
    options: { email?: string; token?: string } = {},
  ) {
    const headers: Record<string, string> = {
      'x-forwarded-for': options.email ? addressFor(options.email) : '203.0.113.250',
    };
    if (body !== undefined) headers['content-type'] = 'application/json';
    if (options.token !== undefined) headers.authorization = `Bearer ${options.token}`;
    const response = await fetch(base + path, {
      method: 'POST',
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  function codeFromLastChallengeMail(email: string) {
    const mail = mails.findLast(
      (candidate) => candidate.to === email && candidate.subject.includes('Mã xác thực'),
    );
    assert.ok(mail, `verification mail for ${email}`);
    const code = /\b\d{6}\b/.exec(mail.text)?.[0];
    assert.ok(code, `six-digit code in ${mail.text}`);
    return code;
  }

  /** Requests one challenge and returns the signed reference plus the emailed code. */
  async function proof(email: string) {
    const response = await post(VERIFICATION_PATH, { email }, { email });
    assert.equal(response.status, 202, JSON.stringify(response.body));
    return { email, challenge: response.body.challenge as string, code: codeFromLastChallengeMail(email) };
  }

  /** Exchanges one verified email code for a management token bound to that address. */
  async function managementToken(email: string) {
    const confirmed = await post(MANAGEMENT_PATH, await proof(email), { email });
    assert.equal(confirmed.status, 200, JSON.stringify(confirmed.body));
    return confirmed.body.accessToken as string;
  }

  let seededPhone = 0;
  function seedBooking(input: {
    roomId: number;
    email: string;
    startsAt: Date;
    endsAt: Date;
    status?: RoomBookingStatusValue;
  }) {
    seededPhone += 1;
    return db.roomBooking.create({
      data: {
        roomId: input.roomId,
        contactName: 'Guest Representative',
        phone: `8490000${String(seededPhone).padStart(4, '0')}`,
        email: input.email,
        guestCount: 2,
        channel: 'ONLINE',
        status: input.status ?? 'HELD',
        expectedCheckinAt: input.startsAt,
        expectedCheckoutAt: input.endsAt,
      },
    });
  }

  const tomorrow = vietnamDate(new Date(Date.now() + MILLISECONDS_PER_DAY));

  // --- 1. A verified code becomes a short-lived management token and is single-use ---
  const emailA = 'guest-a@example.test';
  const proofA = await proof(emailA);
  const confirmedA = await post(MANAGEMENT_PATH, proofA, { email: emailA });
  assert.equal(confirmedA.status, 200, JSON.stringify(confirmedA.body));
  assert.match(confirmedA.body.accessToken, /^[A-Za-z0-9_-]+\.[a-f0-9]{64}$/);
  assert.ok(Date.parse(confirmedA.body.expiresAt) > Date.now());
  const tokenA = confirmedA.body.accessToken as string;

  const replayA = await post(MANAGEMENT_PATH, proofA, { email: emailA });
  assert.equal(replayA.status, 400, JSON.stringify(replayA.body));
  assert.equal(replayA.body.error.code, 'VERIFICATION_EXPIRED');

  const stolenProof = await proof('guest-binding@example.test');
  const stolen = await post(MANAGEMENT_PATH, { ...stolenProof, email: emailA }, { email: emailA });
  assert.equal(stolen.status, 400);
  assert.equal(stolen.body.error.code, 'VERIFICATION_INVALID');

  const expired = await post(LOOKUP_PATH, undefined, {
    email: emailA,
    token: signedToken(emailA, Date.now() - 1_000),
  });
  assert.equal(expired.status, 401);
  assert.equal(expired.body.error.code, 'BOOKING_ACCESS_REQUIRED');

  // --- 2. Lookup returns only the verified email's bookings and never the contact ---
  const bookingA = await seedBooking({
    roomId: roomMain.id,
    email: emailA,
    startsAt: vietnamInstant(tomorrow, '10:00'),
    endsAt: vietnamInstant(tomorrow, '11:00'),
  });
  const emailB = 'guest-b@example.test';
  const bookingB = await seedBooking({
    roomId: roomOther.id,
    email: emailB,
    startsAt: vietnamInstant(tomorrow, '10:00'),
    endsAt: vietnamInstant(tomorrow, '11:00'),
  });

  const lookupA = await post(LOOKUP_PATH, undefined, { email: emailA, token: tokenA });
  assert.equal(lookupA.status, 200, JSON.stringify(lookupA.body));
  assert.equal(lookupA.body.email, emailA);
  assert.equal(lookupA.body.bookings.length, 1);
  const [viewA] = lookupA.body.bookings;
  assert.equal(viewA.bookingCode, bookingCodeFor(bookingA.id));
  assert.equal(viewA.roomId, roomMain.id);
  assert.equal(viewA.roomCode, 'R601');
  assert.equal(viewA.roomName, 'Room R601');
  assert.equal(viewA.guestCount, 2);
  assert.equal(viewA.status, 'HELD');
  assert.equal(viewA.expectedCheckinAt, bookingA.expectedCheckinAt.toISOString());
  assert.equal(
    viewA.cancellationDeadlineAt,
    new Date(bookingA.expectedCheckinAt.getTime() - 120 * MILLISECONDS_PER_MINUTE).toISOString(),
  );
  for (const hidden of ['contactName', 'phone', 'email']) {
    assert.equal(hidden in viewA, false, `${hidden} is never public`);
  }
  const serializedLookup = JSON.stringify(lookupA.body);
  assert.equal(serializedLookup.includes(bookingCodeFor(bookingB.id)), false, 'another guest booking');
  assert.equal(serializedLookup.includes(emailB), false, 'another guest email');

  // --- 3. Cancelling before the deadline frees the interval and writes one audit row ---
  const emailC = 'guest-c@example.test';
  const tokenC = await managementToken(emailC);
  const bookingC = await seedBooking({
    roomId: roomMain.id,
    email: emailC,
    startsAt: vietnamInstant(tomorrow, '14:00'),
    endsAt: vietnamInstant(tomorrow, '15:00'),
  });

  const auditCount = () =>
    db.auditLog.count({ where: { action: 'BOOKING_CANCELLED', entityType: 'room_bookings' } });
  assert.equal(await auditCount(), 0);

  const cancelled = await post(
    CANCEL_PATH,
    { bookingCode: bookingCodeFor(bookingC.id) },
    { email: emailC, token: tokenC },
  );
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.bookingCode, bookingCodeFor(bookingC.id));
  assert.equal(cancelled.body.status, 'CANCELLED');
  assert.equal((await db.roomBooking.findUniqueOrThrow({ where: { id: bookingC.id } })).status, 'CANCELLED');
  assert.equal(await auditCount(), 1);

  const [auditRow] = await db.auditLog.findMany({
    where: { action: 'BOOKING_CANCELLED', entityType: 'room_bookings' },
  });
  assert.deepEqual(auditRow.entityKey, { id: bookingC.id });
  assert.deepEqual(auditRow.details, {
    before: { status: 'HELD' },
    after: { status: 'CANCELLED' },
    reason: 'CUSTOMER_SELF_CANCELLED',
  });
  // Nothing was prepaid, so cancellation never touches money or opens a rental.
  assert.equal(await db.paymentTransaction.count(), 0);
  assert.equal(await db.refundRequest.count(), 0);
  assert.equal(await db.roomRental.count(), 0);

  // The freed interval is immediately bookable online by another customer.
  const emailD = 'guest-d@example.test';
  const proofD = await proof(emailD);
  const rebooked = await post(
    CREATE_PATH,
    {
      roomId: roomMain.id,
      contactName: 'Next Guest',
      phone: '0900000200',
      email: emailD,
      guestCount: 2,
      date: tomorrow,
      startTime: '14:00',
      endTime: '15:00',
      challenge: proofD.challenge,
      code: proofD.code,
    },
    { email: emailD },
  );
  assert.equal(rebooked.status, 201, JSON.stringify(rebooked.body));
  assert.equal(rebooked.body.booking.status, 'HELD');

  // --- 4. Repeated cancellation is idempotent: no second audit row, no refund effect ---
  const cancelledAgain = await post(
    CANCEL_PATH,
    { bookingId: bookingC.id },
    { email: emailC, token: tokenC },
  );
  assert.equal(cancelledAgain.status, 200, JSON.stringify(cancelledAgain.body));
  assert.equal(cancelledAgain.body.bookingCode, bookingCodeFor(bookingC.id));
  assert.equal(cancelledAgain.body.status, 'CANCELLED');
  assert.equal(await auditCount(), 1, 'one BOOKING_CANCELLED row in total');
  assert.equal(await db.paymentTransaction.count(), 0);
  assert.equal(await db.refundRequest.count(), 0);

  const lookupC = await post(LOOKUP_PATH, undefined, { email: emailC, token: tokenC });
  assert.equal(lookupC.status, 200);
  assert.equal(lookupC.body.bookings.length, 1);
  assert.equal(lookupC.body.bookings[0].status, 'CANCELLED');

  // --- 5. Deadline edge and distinct refusals for checked-in, late, and no-show bookings ---
  const emailE = 'guest-e@example.test';
  const tokenE = await managementToken(emailE);
  const now = Date.now();

  const lateBooking = await seedBooking({
    roomId: roomMain.id,
    email: emailE,
    startsAt: new Date(now + 119 * MILLISECONDS_PER_MINUTE),
    endsAt: new Date(now + 179 * MILLISECONDS_PER_MINUTE),
  });
  const beforeDeadline = await seedBooking({
    roomId: roomOther.id,
    email: emailE,
    startsAt: new Date(now + 121 * MILLISECONDS_PER_MINUTE),
    endsAt: new Date(now + 181 * MILLISECONDS_PER_MINUTE),
  });
  const checkedIn = await seedBooking({
    roomId: roomOther.id,
    email: emailE,
    startsAt: new Date(now + 200 * MILLISECONDS_PER_MINUTE),
    endsAt: new Date(now + 260 * MILLISECONDS_PER_MINUTE),
    status: 'CHECKED_IN',
  });
  const noShow = await seedBooking({
    roomId: roomMain.id,
    email: emailE,
    startsAt: new Date(now + 240 * MILLISECONDS_PER_MINUTE),
    endsAt: new Date(now + 300 * MILLISECONDS_PER_MINUTE),
    status: 'NO_SHOW',
  });

  const cancelledInTime = await post(
    CANCEL_PATH,
    { bookingId: beforeDeadline.id },
    { email: emailE, token: tokenE },
  );
  assert.equal(cancelledInTime.status, 200, JSON.stringify(cancelledInTime.body));
  assert.equal(cancelledInTime.body.status, 'CANCELLED');

  const refusedLate = await post(
    CANCEL_PATH,
    { bookingId: lateBooking.id },
    { email: emailE, token: tokenE },
  );
  assert.equal(refusedLate.status, 409, JSON.stringify(refusedLate.body));
  assert.equal(refusedLate.body.error.code, 'BOOKING_NOT_CANCELLABLE');
  assert.match(refusedLate.body.error.message, /cancellation deadline/i);
  assert.doesNotMatch(refusedLate.body.error.message, /check-?out/i);
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: lateBooking.id } })).status,
    'HELD',
  );

  const refusedCheckedIn = await post(
    CANCEL_PATH,
    { bookingId: checkedIn.id },
    { email: emailE, token: tokenE },
  );
  assert.equal(refusedCheckedIn.status, 409, JSON.stringify(refusedCheckedIn.body));
  assert.equal(refusedCheckedIn.body.error.code, 'BOOKING_NOT_CANCELLABLE');
  assert.match(refusedCheckedIn.body.error.message, /check-?out/i);
  assert.notEqual(refusedCheckedIn.body.error.message, refusedLate.body.error.message);
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: checkedIn.id } })).status,
    'CHECKED_IN',
  );

  const refusedNoShow = await post(
    CANCEL_PATH,
    { bookingId: noShow.id },
    { email: emailE, token: tokenE },
  );
  assert.equal(refusedNoShow.status, 409, JSON.stringify(refusedNoShow.body));
  assert.equal(refusedNoShow.body.error.code, 'BOOKING_NOT_CANCELLABLE');
  assert.match(refusedNoShow.body.error.message, /no longer held|no-show/i);
  assert.doesNotMatch(refusedNoShow.body.error.message, /check-?out/i);
  // Refusals never write a cancellation audit row; only the two successful cancels did.
  assert.equal(await auditCount(), 2);

  // --- 6. Another guest's booking is indistinguishable from a missing one ---
  const foreign = await post(
    CANCEL_PATH,
    { bookingCode: bookingCodeFor(bookingB.id) },
    { email: emailE, token: tokenE },
  );
  assert.equal(foreign.status, 404, JSON.stringify(foreign.body));
  assert.equal(foreign.body.error.code, 'BOOKING_NOT_FOUND');
  assert.equal((await db.roomBooking.findUniqueOrThrow({ where: { id: bookingB.id } })).status, 'HELD');

  const missing = await post(
    CANCEL_PATH,
    { bookingCode: bookingCodeFor(999_999) },
    { email: emailE, token: tokenE },
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, 'BOOKING_NOT_FOUND');
  assert.deepEqual(foreign.body, missing.body, 'a foreign booking looks exactly like a missing one');

  // A token for one address never reads another address's bookings.
  const lookupE = await post(LOOKUP_PATH, undefined, { email: emailE, token: tokenE });
  assert.equal(lookupE.status, 200);
  assert.deepEqual(
    new Set(lookupE.body.bookings.map((booking: { bookingCode: string }) => booking.bookingCode)),
    new Set([bookingCodeFor(lateBooking.id), bookingCodeFor(beforeDeadline.id), bookingCodeFor(checkedIn.id), bookingCodeFor(noShow.id)]),
  );
});
