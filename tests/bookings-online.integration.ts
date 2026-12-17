import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { MILLISECONDS_PER_DAY } from '../src/common/constants/time.constants.ts';
import { vietnamDate } from '../src/common/utils/time-interval.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import { transaction } from '../src/database/transaction.ts';
import { withArmedTransactions } from './support/db-integration.ts';
import { consumeBookingCode } from '../src/modules/event-reservations/event-booking-verification.service.ts';
import {
  BOOKING_CANCELLATION_DEADLINE_SETTING_KEY,
  BOOKING_HOLD_GRACE_SETTING_KEY,
} from '../src/modules/bookings/bookings.constants.ts';
import { bookingCodeFor } from '../src/modules/bookings/utils/booking-code.ts';
import {
  type BookingMail,
  createPublicBookingClient,
  raceAtBookingWriteLock,
  seedRoom,
  vietnamInstant,
} from './support/bookings-fixture.ts';
import { serve } from './support/http-fixture.ts';
import { roomsTestDatabaseUrl } from './support/rooms-test-database.ts';

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const target = roomsTestDatabaseUrl(process.env.ROOMS_TEST_DATABASE_URL);
process.env.DATABASE_URL = target;
const TEST_SECRET = 'room-booking-integration-test-only-key';
process.env.ROOM_BOOKING_SECRET = TEST_SECRET;
// The event flow shares this exact key on purpose: the isolation under test comes from the
// room-scoped HMAC domain and the tagged stored hash, not from two different secrets.
process.env.EVENT_BOOKING_SECRET = TEST_SECRET;

test('online study-room booking with email verification on isolated MySQL', async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);

  assert.equal(await db.roomBooking.count(), 0, 'Integration target must be freshly migrated and empty');
  assert.equal(await db.verificationCode.count(), 0);

  await db.systemSetting.create({
    data: { key: BOOKING_HOLD_GRACE_SETTING_KEY, value: '30' },
  });
  await db.systemSetting.create({
    data: { key: BOOKING_CANCELLATION_DEADLINE_SETTING_KEY, value: '120' },
  });

  const roomOnline = await seedRoom(db, 'R301');
  const roomConflict = await seedRoom(db, 'R302');
  const roomRollback = await seedRoom(db, 'R303');
  const roomRaceA = await seedRoom(db, 'R304');
  const roomRaceB = await seedRoom(db, 'R305');

  const mails: BookingMail[] = [];
  let failConfirmation = false;
  const unavailableOtpEmail = 'guest-otp-refused@example.test';
  const base = await serve(
    createApp({
      trustedProxyIp: '127.0.0.1',
      bookingMailer: async (mail) => {
        if (mail.to === unavailableOtpEmail || (failConfirmation && mail.subject.includes('Xác nhận'))) {
          throw Object.assign(new Error('Test SMTP refusal'), { code: 'ECONNREFUSED' });
        }
        mails.push(mail);
      },
    }),
    context,
  );

  const createPath = '/api/v1/public/room-bookings';
  const { addressFor, challenge, codeFromLastChallengeMail, post, proof } =
    createPublicBookingClient(base, mails);

  function onlineBooking(
    roomId: number,
    interval: { startTime: string; endTime: string },
    contact: { phone: string; email: string; proof: { challenge: string; code: string }; guestCount?: number },
  ) {
    return {
      roomId,
      contactName: 'Guest Representative',
      phone: contact.phone,
      email: contact.email,
      guestCount: contact.guestCount ?? 2,
      date: tomorrow,
      ...interval,
      challenge: contact.proof.challenge,
      code: contact.proof.code,
    };
  }

  const tomorrow = vietnamDate(new Date(Date.now() + MILLISECONDS_PER_DAY));

  // --- 1. Challenge issuance exposes the active policy and never echoes the code ---
  const policyEmail = 'guest-policy@example.test';
  const issued = await challenge(policyEmail);
  assert.equal(issued.status, 202, JSON.stringify(issued.body));
  assert.match(issued.body.challenge, /^\d+\.[a-f0-9]{64}$/);
  assert.ok(Date.parse(issued.body.expiresAt) > Date.now());
  assert.deepEqual(issued.body.conditions, {
    holdGraceMinutes: 30,
    cancellationDeadlineMinutes: 120,
  });
  assert.doesNotMatch(JSON.stringify(issued.body), /"code"\s*:/);
  const policyCode = codeFromLastChallengeMail(policyEmail);

  // Resend cooldown is per recipient address and answers with the documented rate-limit code.
  const tooSoon = await challenge(policyEmail);
  assert.equal(tooSoon.status, 429);
  assert.equal(tooSoon.body.error.code, 'RATE_LIMITED');

  const unavailableOtp = await challenge(unavailableOtpEmail);
  assert.equal(unavailableOtp.status, 503, JSON.stringify(unavailableOtp.body));
  assert.equal(unavailableOtp.body.error.code, 'EMAIL_SEND_FAILED');
  assert.equal(unavailableOtp.body.challenge, undefined);
  const cooldown = await challenge(unavailableOtpEmail);
  assert.equal(cooldown.status, 429);
  assert.equal(cooldown.body.error.code, 'RATE_LIMITED');

  // --- 2. Wrong, missing, expired, and exhausted codes create no booking row ---
  const wrongInterval = { startTime: '09:00', endTime: '10:00' };
  const wrongCode = policyCode === '000000' ? '111111' : '000000';
  const wrong = await post(
    createPath,
    onlineBooking(roomOnline.id, wrongInterval, {
      phone: '0900000101',
      email: policyEmail,
      proof: { challenge: issued.body.challenge, code: wrongCode },
    }),
    { address: addressFor(policyEmail) },
  );
  assert.equal(wrong.status, 400, JSON.stringify(wrong.body));
  assert.equal(wrong.body.error.code, 'VERIFICATION_INVALID');
  assert.equal(await db.roomBooking.count(), 0, 'a wrong code creates no booking');
  assert.equal(
    (await db.verificationCode.findFirstOrThrow({ where: { recipientEmail: policyEmail } }))
      .failedAttempts,
    1,
  );

  const forged = await post(
    createPath,
    onlineBooking(roomOnline.id, wrongInterval, {
      phone: '0900000102',
      email: 'guest-forged@example.test',
      proof: { challenge: '1.' + 'a'.repeat(64), code: '123456' },
    }),
    { address: addressFor('guest-forged@example.test') },
  );
  assert.equal(forged.status, 400);
  assert.equal(forged.body.error.code, 'VERIFICATION_INVALID');

  // Another email's challenge reference is never accepted for this email.
  const stolenProof = { challenge: issued.body.challenge, code: policyCode };
  const stolen = await post(
    createPath,
    onlineBooking(roomOnline.id, wrongInterval, {
      phone: '0900000103',
      email: 'guest-stolen@example.test',
      proof: stolenProof,
    }),
    { address: addressFor('guest-stolen@example.test') },
  );
  assert.equal(stolen.status, 400);
  assert.equal(stolen.body.error.code, 'VERIFICATION_INVALID');

  const expiredEmail = 'guest-expired@example.test';
  const expiredProof = await proof(expiredEmail);
  await db.verificationCode.updateMany({
    where: { recipientEmail: expiredEmail },
    data: { expiresAt: new Date(Date.now() - 1_000) },
  });
  const expired = await post(
    createPath,
    onlineBooking(roomOnline.id, wrongInterval, {
      phone: '0900000104',
      email: expiredEmail,
      proof: expiredProof,
    }),
    { address: addressFor(expiredEmail) },
  );
  assert.equal(expired.status, 400);
  assert.equal(expired.body.error.code, 'VERIFICATION_EXPIRED');
  assert.equal(await db.roomBooking.count(), 0, 'an expired code creates no booking');

  const exhaustedEmail = 'guest-exhausted@example.test';
  const exhaustedProof = await proof(exhaustedEmail);
  await db.verificationCode.updateMany({
    where: { recipientEmail: exhaustedEmail },
    data: { failedAttempts: 5 },
  });
  const exhausted = await post(
    createPath,
    onlineBooking(roomOnline.id, wrongInterval, {
      phone: '0900000105',
      email: exhaustedEmail,
      proof: exhaustedProof,
    }),
    { address: addressFor(exhaustedEmail) },
  );
  assert.equal(exhausted.status, 400);
  assert.equal(exhausted.body.error.code, 'VERIFICATION_INVALID');
  assert.equal(await db.roomBooking.count(), 0, 'an exhausted code creates no booking');

  // --- 3. A verified code creates exactly one HELD online booking and is consumed ---
  const onlineEmail = 'guest-online@example.test';
  const onlineProof = await proof(onlineEmail);
  const onlineInterval = { startTime: '10:00', endTime: '11:00' };
  const created = await post(
    createPath,
    onlineBooking(roomOnline.id, onlineInterval, {
      phone: '090 123 4567',
      email: onlineEmail,
      proof: onlineProof,
    }),
    { address: addressFor(onlineEmail) },
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.deliveryStatus, 'SENT');
  const booking = created.body.booking;
  assert.equal(booking.status, 'HELD');
  assert.equal(booking.channel, 'ONLINE');
  assert.equal(booking.bookingCode, bookingCodeFor(booking.id));
  assert.equal(booking.roomId, roomOnline.id);
  assert.equal(booking.expectedCheckinAt, vietnamInstant(tomorrow, onlineInterval.startTime).toISOString());
  assert.equal(booking.expectedCheckoutAt, vietnamInstant(tomorrow, onlineInterval.endTime).toISOString());
  assert.equal(
    booking.cancellationDeadlineAt,
    new Date(
      vietnamInstant(tomorrow, onlineInterval.startTime).getTime() - 120 * 60_000,
    ).toISOString(),
  );
  // The public receipt never repeats the representative contact and carries no staff actions.
  for (const hidden of ['contactName', 'phone', 'email', 'allowedActions']) {
    assert.equal(hidden in booking, false, hidden);
  }
  assert.deepEqual(booking.estimate, {
    amount: 60_000,
    billableMinutes: 60,
    roundingMinutes: 15,
    minimumDurationMinutes: 30,
    estimated: true,
  });
  assert.match(booking.estimateNote, /advisory/i);

  const stored = await db.roomBooking.findUniqueOrThrow({ where: { id: booking.id } });
  assert.equal(stored.status, 'HELD');
  assert.equal(stored.channel, 'ONLINE');
  assert.equal(stored.email, onlineEmail);
  const createdAudit = await db.auditLog.findFirstOrThrow({
    where: { action: 'BOOKING_CREATED', entityType: 'room_bookings' },
    orderBy: { id: 'desc' },
  });
  assert.deepEqual(createdAudit.entityKey, { id: booking.id });
  assert.equal((createdAudit.details as { channel?: string } | null)?.channel, 'ONLINE');

  const confirmation = mails.findLast(
    (mail) => mail.to === onlineEmail && mail.subject.includes('Xác nhận'),
  );
  assert.ok(confirmation, 'a confirmation mail is sent after commit');
  assert.match(confirmation.text, new RegExp(booking.bookingCode));

  // The code is consumed in the same transaction: replaying it refuses and adds no row.
  const replayed = await post(
    createPath,
    onlineBooking(roomOnline.id, { startTime: '11:00', endTime: '12:00' }, {
      phone: '0900000106',
      email: onlineEmail,
      proof: onlineProof,
    }),
    { address: addressFor(onlineEmail) },
  );
  assert.equal(replayed.status, 400);
  assert.equal(replayed.body.error.code, 'VERIFICATION_EXPIRED');
  assert.equal(await db.roomBooking.count(), 1);

  // --- 4. A rolled-back creation leaves its code usable ---
  await db.roomBooking.create({
    data: {
      roomId: roomRollback.id,
      contactName: 'Existing Hold',
      phone: '84900000020',
      guestCount: 2,
      channel: 'STAFF_ASSISTED',
      status: 'HELD',
      expectedCheckinAt: vietnamInstant(tomorrow, '12:00'),
      expectedCheckoutAt: vietnamInstant(tomorrow, '13:00'),
    },
  });
  const rollbackEmail = 'guest-rollback@example.test';
  const rollbackProof = await proof(rollbackEmail);
  const blocked = await post(
    createPath,
    onlineBooking(roomRollback.id, { startTime: '12:30', endTime: '13:30' }, {
      phone: '0900000107',
      email: rollbackEmail,
      proof: rollbackProof,
    }),
    { address: addressFor(rollbackEmail) },
  );
  assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
  assert.equal(blocked.body.error.code, 'BOOKING_SLOT_TAKEN');
  assert.equal(
    await db.roomBooking.count({ where: { email: rollbackEmail } }),
    0,
    'a refused creation stores no booking',
  );
  const afterRollback = await db.verificationCode.findFirstOrThrow({
    where: { recipientEmail: rollbackEmail },
  });
  assert.equal(afterRollback.failedAttempts, 0);
  assert.ok(afterRollback.expiresAt > new Date(), 'the rolled-back attempt did not consume the code');

  const retried = await post(
    createPath,
    onlineBooking(roomRollback.id, { startTime: '14:00', endTime: '15:00' }, {
      phone: '0900000107',
      email: rollbackEmail,
      proof: rollbackProof,
    }),
    { address: addressFor(rollbackEmail) },
  );
  assert.equal(retried.status, 201, JSON.stringify(retried.body));
  assert.equal(retried.body.booking.status, 'HELD');

  // --- 5. The same customer is refused in any room, and the code survives the refusal ---
  const conflictEmail = 'guest-conflict@example.test';
  const conflictProof = await proof(conflictEmail);
  const conflicting = await post(
    createPath,
    onlineBooking(roomConflict.id, { startTime: '10:30', endTime: '11:30' }, {
      phone: '+84 90 123 4567',
      email: conflictEmail,
      proof: conflictProof,
    }),
    { address: addressFor(conflictEmail) },
  );
  assert.equal(conflicting.status, 409, JSON.stringify(conflicting.body));
  assert.equal(conflicting.body.error.code, 'CUSTOMER_BOOKING_CONFLICT');
  assert.equal(await db.roomBooking.count({ where: { email: conflictEmail } }), 0);
  assert.ok(
    (await db.verificationCode.findFirstOrThrow({ where: { recipientEmail: conflictEmail } }))
      .expiresAt > new Date(),
  );

  // --- 6. Room and event booking codes never consume each other ---
  const sharedEmail = 'guest-shared@example.test';
  const sharedProof = await proof(sharedEmail);
  const eventProof = {
    email: sharedEmail,
    scope: ['create', '1', 'Guest Representative', '84901234567', '2', '', 'x'],
  };
  const eventConsumed = await transaction((tx) =>
    consumeBookingCode(tx, eventProof, sharedProof),
  );
  assert.equal(eventConsumed, null, 'the event flow refuses a room booking code');

  const seeded = await db.verificationCode.create({
    data: {
      recipientEmail: 'guest-event-shape@example.test',
      purpose: 'EMAIL_VERIFICATION',
      codeHash: 'c'.repeat(64),
      expiresAt: new Date(Date.now() + 600_000),
    },
  });
  const eventShaped = await post(
    createPath,
    onlineBooking(roomOnline.id, { startTime: '17:00', endTime: '18:00' }, {
      phone: '0900000108',
      email: 'guest-event-shape@example.test',
      proof: { challenge: `${seeded.id}.${'d'.repeat(64)}`, code: '123456' },
    }),
    { address: addressFor('guest-event-shape@example.test') },
  );
  assert.equal(eventShaped.status, 400);
  assert.equal(eventShaped.body.error.code, 'VERIFICATION_INVALID');

  // The room code is still usable after the event flow refused it.
  const sharedCreated = await post(
    createPath,
    onlineBooking(roomOnline.id, { startTime: '18:00', endTime: '19:00' }, {
      phone: '0900000109',
      email: sharedEmail,
      proof: sharedProof,
    }),
    { address: addressFor(sharedEmail) },
  );
  assert.equal(sharedCreated.status, 201, JSON.stringify(sharedCreated.body));

  // --- 7. A confirmation send failure keeps the HELD booking and reports FAILED ---
  const failureEmail = 'guest-mailfailure@example.test';
  const failureProof = await proof(failureEmail);
  let failed: { status: number; body: { deliveryStatus?: string; booking?: { id: number; status: string } } };
  try {
    failConfirmation = true;
    failed = await post(
      createPath,
      onlineBooking(roomOnline.id, { startTime: '19:00', endTime: '20:00' }, {
        phone: '0900000110',
        email: failureEmail,
        proof: failureProof,
      }),
      { address: addressFor(failureEmail) },
    );
  } finally {
    failConfirmation = false;
  }
  assert.equal(failed.status, 201, JSON.stringify(failed.body));
  assert.equal(failed.body.deliveryStatus, 'FAILED');
  assert.equal(failed.body.booking?.status, 'HELD');
  const storedFailed = await db.roomBooking.findUniqueOrThrow({
    where: { id: failed.body.booking?.id },
  });
  assert.equal(storedFailed.status, 'HELD', 'a send failure never cancels the booking');

  // --- 8. Two concurrent cross-room creates for one customer produce exactly one booking ---
  const racePhone = '0933333333';
  const raceEmailA = 'guest-race-a@example.test';
  const raceEmailB = 'guest-race-b@example.test';
  const raceProofA = await proof(raceEmailA);
  const raceProofB = await proof(raceEmailB);
  const raceInterval = { startTime: '20:00', endTime: '21:00' };
  const race = await raceAtBookingWriteLock({
    first: () =>
      post(
        createPath,
        onlineBooking(roomRaceA.id, raceInterval, {
          phone: racePhone,
          email: raceEmailA,
          proof: raceProofA,
        }),
        { address: addressFor(raceEmailA) },
      ),
    second: () =>
      post(
        createPath,
        onlineBooking(roomRaceB.id, raceInterval, {
          phone: '+84 93 333 3333',
          email: raceEmailB,
          proof: raceProofB,
        }),
        { address: addressFor(raceEmailB) },
      ),
    firstLabel: 'first cross-room online booking',
    secondLabel: 'second cross-room online booking',
  });
  assert.deepEqual(
    [race.first.status, race.second.status].sort((left, right) => left - right),
    [201, 409],
    JSON.stringify([race.first.body, race.second.body]),
  );
  const raceConflict = race.first.status === 409 ? race.first.body : race.second.body;
  assert.equal(raceConflict.error.code, 'CUSTOMER_BOOKING_CONFLICT');
  assert.equal(race.matched, 2);
  assert.equal(
    await db.roomBooking.count({ where: { phone: '84933333333' } }),
    1,
    'exactly one cross-room online booking is stored',
  );

  // Move the clock while the real creation-row query is returning.
  const boundaryEmail = 'guest-window-boundary@example.test';
  const boundaryDay = vietnamDate(new Date());
  const startsAt = vietnamInstant(boundaryDay, '09:00');
  context.mock.timers.enable({ apis: ['Date'], now: startsAt.getTime() - 1_000 });
  try {
    const boundaryProof = await proof(boundaryEmail);
    const payload = {
      ...onlineBooking(roomConflict.id, { startTime: '09:00', endTime: '10:00' }, {
        phone: '0900000117', email: boundaryEmail, proof: boundaryProof,
      }),
      date: boundaryDay,
    };
    const postOptions = { address: addressFor(boundaryEmail) };
    const whileWaiting = await withArmedTransactions((tx) => new Proxy(tx, {
      get(target, property, receiver) {
        if (property !== '$queryRaw') return Reflect.get(target, property, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const rows = await target.$queryRaw(strings, ...values);
          if (strings[0].includes('FROM room_booking_write_locks')) context.mock.timers.tick(2_000);
          return rows;
        };
      },
    }), () => post(createPath, payload, postOptions));
    assert.equal(whileWaiting.status, 400, JSON.stringify(whileWaiting.body));
    assert.equal(whileWaiting.body.error.code, 'INVALID_INPUT');
    const todayPast = await post(createPath, payload, postOptions);
    assert.equal(todayPast.status, 400, JSON.stringify(todayPast.body));
    assert.equal(todayPast.body.error.code, 'INVALID_INPUT');
    assert.equal(await db.roomBooking.count({ where: { email: boundaryEmail } }), 0);
    assert.equal(mails.filter(({ to }) => to === boundaryEmail).length, 1);
    const rebooked = await post(createPath, { ...payload, startTime: '10:00', endTime: '11:00' }, postOptions);
    assert.equal(rebooked.status, 201, JSON.stringify(rebooked.body));
  } finally {
    context.mock.timers.reset();
  }

  const windowEmail = 'guest-booking-window@example.test';
  const windowProof = await proof(windowEmail);
  const windowPayload = onlineBooking(roomConflict.id, { startTime: '07:00', endTime: '08:00' }, {
    phone: '0900000118',
    email: windowEmail,
    proof: windowProof,
  });
  const yesterday = vietnamDate(new Date(Date.now() - MILLISECONDS_PER_DAY));
  const lastDay = vietnamDate(new Date(Date.now() + 6 * MILLISECONDS_PER_DAY));
  const options = { address: addressFor(windowEmail) };
  const old = await post(createPath, { ...windowPayload, date: yesterday }, options);
  assert.equal(old.status, 400, JSON.stringify(old.body));
  assert.equal(old.body.error.code, 'INVALID_INPUT');
  assert.equal(await db.roomBooking.count({ where: { email: windowEmail } }), 0);
  assert.equal(mails.filter(({ to }) => to === windowEmail).length, 1);
  const lastDayBooking = await post(createPath, { ...windowPayload, date: lastDay }, options);
  assert.equal(lastDayBooking.status, 201, JSON.stringify(lastDayBooking.body));

});
