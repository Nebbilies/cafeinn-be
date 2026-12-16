import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { MILLISECONDS_PER_DAY, VIETNAM_OFFSET } from '../src/common/constants/time.constants.ts';
import { vietnamDate } from '../src/common/utils/time-interval.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import { transaction, type Transaction } from '../src/database/transaction.ts';
import { consumeBookingCode } from '../src/modules/event-reservations/event-booking-verification.service.ts';
import {
  BOOKING_CANCELLATION_DEADLINE_SETTING_KEY,
  BOOKING_HOLD_GRACE_SETTING_KEY,
  bookingCodeFor,
} from '../src/modules/bookings/bookings.constants.ts';
import { bookingIdentityLockName } from '../src/modules/bookings/bookings.identity-locks.ts';
import { waitForLockPoint, withArmedTransactions } from './support/db-integration.ts';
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

/** Half-hour grid boundary of an Asia/Ho_Chi_Minh calendar date, as an instant. */
function vietnamInstant(date: string, time: string) {
  return new Date(`${date}T${time}:00${VIETNAM_OFFSET}`);
}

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
  const roomOnline = await createRoom('R301');
  const roomConflict = await createRoom('R302');
  const roomRollback = await createRoom('R303');
  const roomRaceA = await createRoom('R304');
  const roomRaceB = await createRoom('R305');

  const mails: { to: string; subject: string; text: string }[] = [];
  let failConfirmation = false;
  const base = await serve(
    createApp({
      trustedProxyIp: '127.0.0.1',
      bookingMailer: async (mail) => {
        if (failConfirmation && mail.subject.includes('Xác nhận')) {
          throw Object.assign(new Error('Test SMTP refusal'), { code: 'ECONNREFUSED' });
        }
        mails.push(mail);
      },
    }),
    context,
  );

  const challengePath = '/api/v1/public/room-bookings/verification';
  const createPath = '/api/v1/public/room-bookings';
  let proxyAddress = 1;
  const senderAddresses = new Map<string, string>();

  async function post(path: string, body: unknown, address?: string) {
    const response = await fetch(base + path, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(address ? { 'x-forwarded-for': address } : {}),
      },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  }

  function addressFor(email: string) {
    let address = senderAddresses.get(email);
    if (address === undefined) {
      address = `198.51.100.${proxyAddress++}`;
      senderAddresses.set(email, address);
    }
    return address;
  }

  async function challenge(email: string) {
    const response = await post(challengePath, { email }, addressFor(email));
    return response;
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
    const response = await challenge(email);
    assert.equal(response.status, 202, JSON.stringify(response.body));
    return { challenge: response.body.challenge as string, code: codeFromLastChallengeMail(email) };
  }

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
    addressFor(policyEmail),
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
    addressFor('guest-forged@example.test'),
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
    addressFor('guest-stolen@example.test'),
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
    addressFor(expiredEmail),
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
    addressFor(exhaustedEmail),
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
    addressFor(onlineEmail),
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.deliveryStatus, 'SENT');
  const booking = created.body.booking;
  assert.equal(booking.status, 'HELD');
  assert.equal(booking.channel, 'ONLINE');
  assert.equal(booking.bookingCode, bookingCodeFor(booking.id));
  assert.equal(booking.roomId, roomOnline.id);
  assert.equal(booking.email, onlineEmail);
  assert.equal(booking.phone, '84901234567');
  assert.equal(booking.expectedCheckinAt, vietnamInstant(tomorrow, onlineInterval.startTime).toISOString());
  assert.equal(booking.expectedCheckoutAt, vietnamInstant(tomorrow, onlineInterval.endTime).toISOString());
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
    addressFor(onlineEmail),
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
    addressFor(rollbackEmail),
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
    addressFor(rollbackEmail),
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
    addressFor(conflictEmail),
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
    addressFor('guest-event-shape@example.test'),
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
    addressFor(sharedEmail),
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
      addressFor(failureEmail),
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
  const identityLockName = bookingIdentityLockName('phone:84933333333');
  let signalFirstLocked!: () => void;
  const firstLocked = new Promise<void>((resolve) => {
    signalFirstLocked = resolve;
  });
  let signalSecondAttempt!: () => void;
  const secondAttempt = new Promise<void>((resolve) => {
    signalSecondAttempt = resolve;
  });
  let releaseLock!: () => void;
  const lockGate = new Promise<void>((resolve) => {
    releaseLock = resolve;
  });
  let matchedIdentityLocks = 0;

  function armIdentityLock(tx: Transaction) {
    return new Proxy(tx, {
      get(target, property, receiver) {
        if (property !== '$queryRaw') return Reflect.get(target, property, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const rendered = strings.join('?');
          if (!/\bGET_LOCK\b/.test(rendered) || values[0] !== identityLockName) {
            return target.$queryRaw(strings, ...values);
          }
          matchedIdentityLocks += 1;
          if (matchedIdentityLocks > 1) {
            const query = target.$queryRaw(strings, ...values);
            signalSecondAttempt();
            return query;
          }
          const rows = await target.$queryRaw(strings, ...values);
          signalFirstLocked();
          await lockGate;
          return rows;
        };
      },
    });
  }

  let firstRace: ReturnType<typeof post> | undefined;
  let secondRace: ReturnType<typeof post> | undefined;
  try {
    await withArmedTransactions(armIdentityLock, async () => {
      firstRace = post(
        createPath,
        onlineBooking(roomRaceA.id, raceInterval, {
          phone: racePhone,
          email: raceEmailA,
          proof: raceProofA,
        }),
        addressFor(raceEmailA),
      );
      await waitForLockPoint(firstLocked, firstRace, 'first cross-room online booking');
      secondRace = post(
        createPath,
        onlineBooking(roomRaceB.id, raceInterval, {
          phone: '+84 93 333 3333',
          email: raceEmailB,
          proof: raceProofB,
        }),
        addressFor(raceEmailB),
      );
      await waitForLockPoint(secondAttempt, secondRace, 'second cross-room online booking');
    });
    if (!firstRace || !secondRace) throw new Error('cross-room online workers were not started');
  } finally {
    releaseLock();
  }
  const [raceOne, raceTwo] = await Promise.all([firstRace, secondRace]);
  assert.deepEqual(
    [raceOne.status, raceTwo.status].sort((left, right) => left - right),
    [201, 409],
    JSON.stringify([raceOne.body, raceTwo.body]),
  );
  const raceConflict = raceOne.status === 409 ? raceOne.body : raceTwo.body;
  assert.equal(raceConflict.error.code, 'CUSTOMER_BOOKING_CONFLICT');
  assert.equal(matchedIdentityLocks, 2);
  assert.equal(
    await db.roomBooking.count({ where: { phone: '84933333333' } }),
    1,
    'exactly one cross-room online booking is stored',
  );
});
