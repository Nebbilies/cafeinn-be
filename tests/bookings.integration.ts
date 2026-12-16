import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import {
  MILLISECONDS_PER_DAY,
  VIETNAM_OFFSET,
} from '../src/common/constants/time.constants.ts';
import { vietnamDate } from '../src/common/utils/time-interval.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import { type Transaction, transaction } from '../src/database/transaction.ts';
import { hashPassword } from '../src/modules/auth/auth-password.ts';
import {
  bookingCodeFor,
  BOOKING_HOLD_GRACE_SETTING_KEY,
  type RoomBookingStatusValue,
} from '../src/modules/bookings/bookings.constants.ts';
import { bookingIdentityLockName } from '../src/modules/bookings/bookings.identity-locks.ts';
import { hasRoomIntervalConflict } from '../src/modules/rooms/rooms.public.ts';
import { releaseDueHeldBookings } from '../src/modules/bookings/bookings.public.ts';
import {
  isRowLockOn,
  login,
  requestJson,
  waitForLockPoint,
  withArmedTransactions,
} from './support/db-integration.ts';
import { serve } from './support/http-fixture.ts';
import { roomsTestDatabaseUrl } from './support/rooms-test-database.ts';

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const target = roomsTestDatabaseUrl(process.env.ROOMS_TEST_DATABASE_URL);
process.env.DATABASE_URL = target;

/** Half-hour grid boundary of an Asia/Ho_Chi_Minh calendar date, as an instant. */
function vietnamInstant(date: string, time: string) {
  return new Date(`${date}T${time}:00${VIETNAM_OFFSET}`);
}

/** Seeds one booking with an explicit status so calendar filters can be exercised. */
function seedCalendarBooking(
  db: ReturnType<typeof getPrisma>,
  input: {
    roomId: number;
    startsAt: Date;
    endsAt: Date;
    status: RoomBookingStatusValue;
    phone: string;
    contactName: string;
  },
) {
  return db.roomBooking.create({
    data: {
      roomId: input.roomId,
      contactName: input.contactName,
      phone: input.phone,
      guestCount: 2,
      channel: 'STAFF_ASSISTED',
      status: input.status,
      expectedCheckinAt: input.startsAt,
      expectedCheckoutAt: input.endsAt,
    },
  });
}

/** True when any object in the response tree carries the named property. */
function hasKey(value: unknown, key: string): boolean {
  if (Array.isArray(value)) return value.some((item) => hasKey(item, key));
  if (typeof value !== 'object' || value === null) return false;
  return Object.entries(value).some(
    ([name, child]) => name === key || hasKey(child, key),
  );
}

test('staff assisted study-room booking on isolated MySQL', async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);

  assert.equal(
    await db.employee.count(),
    0,
    'Integration target must be freshly migrated and empty',
  );
  assert.equal(await db.studyRoom.count(), 0);

  const roomsManage = await db.permission.create({ data: { code: 'rooms.manage' } });
  const salesManage = await db.permission.create({ data: { code: 'sales.manage' } });
  const managerRole = await db.role.create({
    data: { name: 'ADMIN', rolePermissions: { create: { permissionId: roomsManage.id } } },
  });
  const salesRole = await db.role.create({
    data: { name: 'SALES_STAFF', rolePermissions: { create: { permissionId: salesManage.id } } },
  });
  // A staff account with neither booking permission: 403 FORBIDDEN.
  const floorRole = await db.role.create({ data: { name: 'EVENT_STAFF' } });

  const password = 'test-Bookings-123';
  const passwordHash = await hashPassword(password);
  const createEmployee = (username: string, roleId: number) =>
    db.employee.create({
      data: {
        username,
        fullName: `Booking ${username}`,
        email: `${username}@example.test`,
        passwordHash,
        status: 'ACTIVE',
        employeeRoles: { create: { roleId } },
      },
    });

  await createEmployee('bookings-manager', managerRole.id);
  const sales = await createEmployee('bookings-sales', salesRole.id);
  await createEmployee('bookings-floor', floorRole.id);
  // Concurrency workers log in as different employees: authorization locks the caller's own
  // employee row, so one shared session would serialize them before the booking locks.
  const secondSales = await createEmployee('bookings-sales-two', salesRole.id);
  assert.notEqual(secondSales.id, sales.id);

  const base = await serve(createApp(), context);
  const managerSession = await login(base, 'bookings-manager', password);
  const salesSession = await login(base, 'bookings-sales', password);
  const floorSession = await login(base, 'bookings-floor', password);
  const secondSalesSession = await login(base, 'bookings-sales-two', password);

  const tomorrow = vietnamDate(new Date(Date.now() + MILLISECONDS_PER_DAY));

  const createRoom = async (code: string, capacity: number, hourlyRate: number, minimumDurationMinutes: number) => {
    const created = await requestJson(base, 'POST', '/api/v1/rooms', managerSession.cookie, {
      code,
      name: `Room ${code}`,
      capacity,
      hourlyRate,
      minimumDurationMinutes,
    });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    return created.body as { id: number; code: string; name: string };
  };

  const roomA = await createRoom('R201', 4, 60_000, 60);
  const roomSmall = await createRoom('R202', 2, 60_000, 30);
  const roomHeld = await createRoom('R203', 4, 60_000, 30);
  const roomCheckedIn = await createRoom('R204', 4, 60_000, 30);
  const roomRental = await createRoom('R205', 4, 60_000, 30);
  const roomStale = await createRoom('R206', 4, 60_000, 30);
  const roomIdentity = await createRoom('R207', 4, 60_000, 30);
  const roomIdentityTwo = await createRoom('R208', 4, 60_000, 30);
  const roomRace = await createRoom('R209', 4, 60_000, 30);
  const roomCrossA = await createRoom('R210', 4, 60_000, 30);
  const roomCrossB = await createRoom('R211', 4, 60_000, 30);
  const roomMaintenance = await createRoom('R212', 4, 60_000, 30);
  const roomDeleted = await createRoom('R213', 4, 60_000, 30);

  const maintenance = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomMaintenance.id}/enter-maintenance`,
    managerSession.cookie,
    { resolutions: [] },
  );
  assert.equal(maintenance.status, 200);
  const deleted = await requestJson(
    base,
    'DELETE',
    `/api/v1/rooms/${roomDeleted.id}`,
    managerSession.cookie,
  );
  assert.equal(deleted.status, 204);

  const bookingBody = (
    roomId: number,
    interval: { startTime: string; endTime: string },
    contact: { phone: string; email?: string | null; guestCount?: number; contactName?: string },
  ) => ({
    roomId,
    contactName: contact.contactName ?? 'Guest Representative',
    phone: contact.phone,
    ...(contact.email === undefined ? {} : { email: contact.email }),
    guestCount: contact.guestCount ?? 2,
    date: tomorrow,
    ...interval,
  });
  const book = (cookie: string, body: unknown) =>
    requestJson(base, 'POST', '/api/v1/bookings', cookie, body);

  // --- 1. Authorization ---
  const anonymous = await fetch(`${base}/api/v1/bookings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(bookingBody(roomA.id, { startTime: '08:00', endTime: '08:30' }, { phone: '0900000001' })),
  });
  assert.equal(anonymous.status, 401);
  assert.equal((await anonymous.json()).error.code, 'SESSION_REQUIRED');

  const forbidden = await book(
    floorSession.cookie,
    bookingBody(roomA.id, { startTime: '08:00', endTime: '08:30' }, { phone: '0900000001' }),
  );
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, 'FORBIDDEN');

  // --- 2. Creation, derived booking code, advisory estimate, audit, optional email ---
  const created = await book(
    salesSession.cookie,
    bookingBody(roomA.id, { startTime: '08:00', endTime: '09:30' }, { phone: '0900000001' }),
  );
  assert.equal(created.status, 201, JSON.stringify(created.body));
  assert.equal(created.body.id > 0, true);
  assert.equal(created.body.bookingCode, bookingCodeFor(created.body.id));
  assert.match(created.body.bookingCode, /^DP\d{3,}$/);
  assert.equal(created.body.status, 'HELD');
  assert.equal(created.body.channel, 'STAFF_ASSISTED');
  assert.equal(created.body.roomId, roomA.id);
  assert.equal(created.body.roomCode, 'R201');
  assert.equal(created.body.roomName, 'Room R201');
  assert.equal(created.body.guestCount, 2);
  // The stored representative phone is the normalised identity form and email stays absent.
  assert.equal(created.body.phone, '84900000001');
  assert.equal(created.body.email, null);
  assert.equal(created.body.expectedCheckinAt, vietnamInstant(tomorrow, '08:00').toISOString());
  assert.equal(created.body.expectedCheckoutAt, vietnamInstant(tomorrow, '09:30').toISOString());
  // 90 minutes bill at 60 000/hour; the 60-minute minimum never lowers a longer stay.
  assert.deepEqual(created.body.estimate, {
    amount: 90_000,
    billableMinutes: 90,
    roundingMinutes: 15,
    minimumDurationMinutes: 60,
    estimated: true,
  });
  assert.match(created.body.estimateNote, /advisory/i);

  const storedBooking = await db.roomBooking.findUniqueOrThrow({
    where: { id: created.body.id },
  });
  assert.equal(storedBooking.status, 'HELD');
  assert.equal(storedBooking.channel, 'STAFF_ASSISTED');
  assert.equal(storedBooking.email, null);
  assert.equal(storedBooking.phone, '84900000001');
  assert.equal(storedBooking.guestCount, 2);

  const createdAudit = await db.auditLog.findFirstOrThrow({
    where: { action: 'BOOKING_CREATED', entityType: 'room_bookings' },
    orderBy: { id: 'desc' },
  });
  assert.equal(createdAudit.employeeId, sales.id);
  assert.deepEqual(createdAudit.entityKey, { id: created.body.id });
  assert.equal(
    (createdAudit.details as { channel?: string } | null)?.channel,
    'STAFF_ASSISTED',
  );

  // The room's minimum duration is a billing floor, never a locked price.
  const floored = await book(
    salesSession.cookie,
    bookingBody(roomA.id, { startTime: '09:30', endTime: '10:00' }, { phone: '0900000002' }),
  );
  assert.equal(floored.status, 201, JSON.stringify(floored.body));
  assert.equal(floored.body.estimate.billableMinutes, 60);
  assert.equal(floored.body.estimate.amount, 60_000);
  assert.equal(floored.body.estimate.estimated, true);

  // --- 3. Capacity: equal to capacity succeeds, one above fails ---
  const atCapacity = await book(
    secondSalesSession.cookie,
    bookingBody(roomSmall.id, { startTime: '08:00', endTime: '08:30' }, { phone: '0900000003', guestCount: 2 }),
  );
  assert.equal(atCapacity.status, 201, JSON.stringify(atCapacity.body));

  const overCapacity = await book(
    secondSalesSession.cookie,
    bookingBody(roomSmall.id, { startTime: '10:00', endTime: '10:30' }, { phone: '0900000004', guestCount: 3 }),
  );
  assert.equal(overCapacity.status, 409);
  assert.equal(overCapacity.body.error.code, 'ROOM_CAPACITY_EXCEEDED');

  // --- 4. Serviceability ---
  const unavailable = await book(
    salesSession.cookie,
    bookingBody(roomMaintenance.id, { startTime: '10:00', endTime: '10:30' }, { phone: '0900000005' }),
  );
  assert.equal(unavailable.status, 422);
  assert.equal(unavailable.body.error.code, 'ROOM_UNAVAILABLE');

  const softDeleted = await book(
    salesSession.cookie,
    bookingBody(roomDeleted.id, { startTime: '10:00', endTime: '10:30' }, { phone: '0900000006' }),
  );
  assert.equal(softDeleted.status, 404);
  assert.equal(softDeleted.body.error.code, 'ROOM_NOT_FOUND');

  const missingRoom = await book(
    salesSession.cookie,
    bookingBody(999_999, { startTime: '10:00', endTime: '10:30' }, { phone: '0900000007' }),
  );
  assert.equal(missingRoom.status, 404);
  assert.equal(missingRoom.body.error.code, 'ROOM_NOT_FOUND');

  // --- 5. Effective-hold, checked-in, and active-rental conflicts; expired hold and adjacency ---
  const heldBooking = await book(
    salesSession.cookie,
    bookingBody(roomHeld.id, { startTime: '10:00', endTime: '11:00' }, { phone: '0900000010' }),
  );
  assert.equal(heldBooking.status, 201, JSON.stringify(heldBooking.body));

  const overlapHeld = await book(
    salesSession.cookie,
    bookingBody(roomHeld.id, { startTime: '10:30', endTime: '11:30' }, { phone: '0900000011' }),
  );
  assert.equal(overlapHeld.status, 409);
  assert.equal(overlapHeld.body.error.code, 'BOOKING_SLOT_TAKEN');

  // Adjacent intervals do not conflict.
  const adjacent = await book(
    salesSession.cookie,
    bookingBody(roomHeld.id, { startTime: '11:00', endTime: '12:00' }, { phone: '0900000012' }),
  );
  assert.equal(adjacent.status, 201, JSON.stringify(adjacent.body));

  await db.roomBooking.create({
    data: {
      roomId: roomCheckedIn.id,
      contactName: 'Checked In Guest',
      phone: '84900000013',
      guestCount: 2,
      channel: 'STAFF_ASSISTED',
      status: 'CHECKED_IN',
      expectedCheckinAt: vietnamInstant(tomorrow, '10:00'),
      expectedCheckoutAt: vietnamInstant(tomorrow, '11:00'),
    },
  });
  const overlapCheckedIn = await book(
    salesSession.cookie,
    bookingBody(roomCheckedIn.id, { startTime: '10:30', endTime: '11:30' }, { phone: '0900000014' }),
  );
  assert.equal(overlapCheckedIn.status, 409);
  assert.equal(overlapCheckedIn.body.error.code, 'BOOKING_SLOT_TAKEN');

  await db.roomRental.create({
    data: {
      roomId: roomRental.id,
      contactName: 'Walk-in Guest',
      phone: '84900000030',
      guestCount: 2,
      checkedInAt: vietnamInstant(tomorrow, '09:00'),
      expectedCheckoutAt: vietnamInstant(tomorrow, '11:00'),
      hourlyRate: 60_000,
      minimumDurationMinutes: 30,
      roundingMinutes: 15,
    },
  });
  const overlapRental = await book(
    salesSession.cookie,
    bookingBody(roomRental.id, { startTime: '10:00', endTime: '10:30' }, { phone: '0900000015' }),
  );
  assert.equal(overlapRental.status, 409);
  assert.equal(overlapRental.body.error.code, 'BOOKING_SLOT_TAKEN');

  // A hold whose start plus the configured grace already passed no longer blocks its room.
  await db.roomBooking.create({
    data: {
      roomId: roomStale.id,
      contactName: 'Stale Hold Guest',
      phone: '84900000016',
      guestCount: 2,
      channel: 'STAFF_ASSISTED',
      status: 'HELD',
      expectedCheckinAt: new Date(Date.now() - 3 * 60 * 60_000),
      expectedCheckoutAt: new Date(Date.now() + 2 * MILLISECONDS_PER_DAY),
    },
  });
  const afterExpiredHold = await book(
    salesSession.cookie,
    bookingBody(roomStale.id, { startTime: '10:00', endTime: '11:00' }, { phone: '0900000017' }),
  );
  assert.equal(afterExpiredHold.status, 201, JSON.stringify(afterExpiredHold.body));

  // --- 6. Same customer in any room: normalised phone OR normalised email ---
  const phoneOwner = await book(
    salesSession.cookie,
    bookingBody(roomIdentity.id, { startTime: '14:00', endTime: '15:00' }, { phone: '0901234567' }),
  );
  assert.equal(phoneOwner.status, 201, JSON.stringify(phoneOwner.body));

  const samePhoneElsewhere = await book(
    salesSession.cookie,
    bookingBody(roomIdentityTwo.id, { startTime: '14:30', endTime: '15:30' }, { phone: '+84 90 123 4567' }),
  );
  assert.equal(samePhoneElsewhere.status, 409);
  assert.equal(samePhoneElsewhere.body.error.code, 'CUSTOMER_BOOKING_CONFLICT');

  // The guest rule also wins when the repeated booking would collide with the same room.
  const samePhoneSameRoom = await book(
    salesSession.cookie,
    bookingBody(roomIdentity.id, { startTime: '14:30', endTime: '15:30' }, { phone: '0901234567' }),
  );
  assert.equal(samePhoneSameRoom.status, 409);
  assert.equal(samePhoneSameRoom.body.error.code, 'CUSTOMER_BOOKING_CONFLICT');

  const emailOwner = await book(
    salesSession.cookie,
    bookingBody(roomIdentity.id, { startTime: '15:00', endTime: '16:00' }, {
      phone: '0909000001',
      email: ' Guest@Example.Test ',
    }),
  );
  assert.equal(emailOwner.status, 201, JSON.stringify(emailOwner.body));
  assert.equal(emailOwner.body.email, 'guest@example.test');

  const sameEmailElsewhere = await book(
    salesSession.cookie,
    bookingBody(roomIdentityTwo.id, { startTime: '15:30', endTime: '16:30' }, {
      phone: '0909000002',
      email: 'guest@example.test',
    }),
  );
  assert.equal(sameEmailElsewhere.status, 409);
  assert.equal(sameEmailElsewhere.body.error.code, 'CUSTOMER_BOOKING_CONFLICT');

  // The same customer may book a non-overlapping interval.
  const laterSameCustomer = await book(
    salesSession.cookie,
    bookingBody(roomIdentityTwo.id, { startTime: '17:00', endTime: '18:00' }, { phone: '090 123 4567' }),
  );
  assert.equal(laterSameCustomer.status, 201, JSON.stringify(laterSameCustomer.body));

  // --- 7. Concurrent same-room creates: exactly one HELD booking ---
  // Gated on the real study_rooms row lock. The first worker holds the lock, the second blocks
  // on it, then observes the committed booking and is refused with BOOKING_SLOT_TAKEN.
  let signalFirstLocked!: () => void;
  const firstLocked = new Promise<void>((resolve) => {
    signalFirstLocked = resolve;
  });
  let signalSecondLocked!: () => void;
  const secondLocked = new Promise<void>((resolve) => {
    signalSecondLocked = resolve;
  });
  let releaseFirstLock!: () => void;
  const firstLockGate = new Promise<void>((resolve) => {
    releaseFirstLock = resolve;
  });
  let matchedRoomLocks = 0;

  function armRoomLock(tx: Transaction) {
    return new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== '$queryRaw') return Reflect.get(target, prop, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (!isRowLockOn(strings, values, 'FROM study_rooms', roomRace.id)) {
            return target.$queryRaw(strings, ...values);
          }
          matchedRoomLocks += 1;
          if (matchedRoomLocks > 1) {
            const query = target.$queryRaw(strings, ...values);
            signalSecondLocked();
            return query;
          }
          const rows = await target.$queryRaw(strings, ...values);
          signalFirstLocked();
          await firstLockGate;
          return rows;
        };
      },
    });
  }

  const raceInterval = { startTime: '19:00', endTime: '20:00' };
  let firstRoomRace: ReturnType<typeof book> | undefined;
  let secondRoomRace: ReturnType<typeof book> | undefined;
  try {
    await withArmedTransactions(armRoomLock, async () => {
      firstRoomRace = book(
        managerSession.cookie,
        bookingBody(roomRace.id, raceInterval, { phone: '0900000020' }),
      );
      await waitForLockPoint(firstLocked, firstRoomRace, 'first same-room booking attempt');
      secondRoomRace = book(
        salesSession.cookie,
        bookingBody(roomRace.id, raceInterval, { phone: '0900000021' }),
      );
      await waitForLockPoint(secondLocked, secondRoomRace, 'second same-room booking attempt');
    });
    if (!firstRoomRace || !secondRoomRace) {
      throw new Error('same-room booking workers were not started');
    }
    releaseFirstLock();
    const [roomRaceOne, roomRaceTwo] = await Promise.all([firstRoomRace, secondRoomRace]);
    assert.deepEqual(
      [roomRaceOne.status, roomRaceTwo.status].sort((left, right) => left - right),
      [201, 409],
    );
    const roomRaceConflict = roomRaceOne.status === 409 ? roomRaceOne.body : roomRaceTwo.body;
    assert.equal(roomRaceConflict.error.code, 'BOOKING_SLOT_TAKEN');
  } finally {
    releaseFirstLock();
    await Promise.allSettled([firstRoomRace, secondRoomRace]);
  }
  assert.equal(matchedRoomLocks, 2);
  assert.equal(
    await db.roomBooking.count({
      where: {
        roomId: roomRace.id,
        expectedCheckinAt: vietnamInstant(tomorrow, raceInterval.startTime),
      },
    }),
    1,
  );

  // --- 8. Concurrent cross-room creates for one customer: exactly one booking ---
  // Gated on the real identity advisory lock. Both workers share the normalised phone key though
  // they write different rooms, so only the identity lock serialises them.
  const identityLockName = bookingIdentityLockName('phone:84912345678');
  let signalFirstIdentityHeld!: () => void;
  const firstIdentityHeld = new Promise<void>((resolve) => {
    signalFirstIdentityHeld = resolve;
  });
  let signalSecondIdentityAttempt!: () => void;
  const secondIdentityAttempt = new Promise<void>((resolve) => {
    signalSecondIdentityAttempt = resolve;
  });
  let releaseIdentityLock!: () => void;
  const identityLockGate = new Promise<void>((resolve) => {
    releaseIdentityLock = resolve;
  });
  let matchedIdentityLocks = 0;

  function armIdentityLock(tx: Transaction) {
    return new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== '$queryRaw') return Reflect.get(target, prop, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const rendered = strings.join('?');
          if (!/\bGET_LOCK\b/.test(rendered) || values[0] !== identityLockName) {
            return target.$queryRaw(strings, ...values);
          }
          matchedIdentityLocks += 1;
          if (matchedIdentityLocks > 1) {
            const query = target.$queryRaw(strings, ...values);
            signalSecondIdentityAttempt();
            return query;
          }
          const rows = await target.$queryRaw(strings, ...values);
          signalFirstIdentityHeld();
          await identityLockGate;
          return rows;
        };
      },
    });
  }

  const identityInterval = { startTime: '21:00', endTime: '22:00' };
  let firstIdentityRace: ReturnType<typeof book> | undefined;
  let secondIdentityRace: ReturnType<typeof book> | undefined;
  try {
    await withArmedTransactions(armIdentityLock, async () => {
      firstIdentityRace = book(
        managerSession.cookie,
        bookingBody(roomCrossA.id, identityInterval, { phone: '0912345678' }),
      );
      await waitForLockPoint(firstIdentityHeld, firstIdentityRace, 'first cross-room booking attempt');
      secondIdentityRace = book(
        secondSalesSession.cookie,
        bookingBody(roomCrossB.id, identityInterval, { phone: '+84 91 234 5678' }),
      );
      await waitForLockPoint(
        secondIdentityAttempt,
        secondIdentityRace,
        'second cross-room booking attempt',
      );
    });
    if (!firstIdentityRace || !secondIdentityRace) {
      throw new Error('cross-room booking workers were not started');
    }
    releaseIdentityLock();
    const [identityRaceOne, identityRaceTwo] = await Promise.all([
      firstIdentityRace,
      secondIdentityRace,
    ]);
    assert.deepEqual(
      [identityRaceOne.status, identityRaceTwo.status].sort((left, right) => left - right),
      [201, 409],
    );
    const identityConflict =
      identityRaceOne.status === 409 ? identityRaceOne.body : identityRaceTwo.body;
    assert.equal(identityConflict.error.code, 'CUSTOMER_BOOKING_CONFLICT');
  } finally {
    releaseIdentityLock();
    await Promise.allSettled([firstIdentityRace, secondIdentityRace]);
  }
  assert.equal(matchedIdentityLocks, 2);
  assert.equal(
    await db.roomBooking.count({
      where: {
        roomId: { in: [roomCrossA.id, roomCrossB.id] },
        expectedCheckinAt: vietnamInstant(tomorrow, identityInterval.startTime),
      },
    }),
    1,
  );
  // No advisory lock survives the requests: a third create for the same customer now resolves
  // against stored data instead of waiting.
  const afterRace = await book(
    secondSalesSession.cookie,
    bookingBody(roomCrossB.id, { startTime: '22:00', endTime: '22:30' }, { phone: '0912345678' }),
  );
  assert.equal(afterRace.status, 201, JSON.stringify(afterRace.body));

  // --- 9. A stuck identity lock holder bounds the wait instead of hanging the request ---
  // Another session keeps the guest's identity lock; the create must give up after the documented
  // timeout and answer with the stable BOOKING_CONFLICT code.
  const stuckPhone = '0999000009';
  const stuckLock = bookingIdentityLockName('phone:84999000009');
  let releaseStuckLock!: () => void;
  const stuckLockGate = new Promise<void>((resolve) => {
    releaseStuckLock = resolve;
  });
  let signalStuckLock!: () => void;
  const stuckLockHeld = new Promise<void>((resolve) => {
    signalStuckLock = resolve;
  });
  const stuckHolder = transaction(async (tx) => {
    await tx.$queryRaw`SELECT GET_LOCK(${stuckLock}, 0) AS acquired`;
    signalStuckLock();
    await stuckLockGate;
  });
  try {
    await stuckLockHeld;
    const startedAt = Date.now();
    const blocked = await book(
      salesSession.cookie,
      bookingBody(roomCrossB.id, { startTime: '22:30', endTime: '23:00' }, { phone: stuckPhone }),
    );
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, 'BOOKING_CONFLICT');
    assert.ok(Date.now() - startedAt >= 4_500, 'the wait must be bounded, not immediate');
    assert.equal(
      await db.roomBooking.count({ where: { phone: '84999000009' } }),
      0,
      'a bounded lock wait creates no booking',
    );
  } finally {
    releaseStuckLock();
    await stuckHolder;
  }

  // --- 10. Staff calendar authorization: 401 without a session, 403 without a grant ---
  const anonymousCalendar = await fetch(`${base}/api/v1/bookings`);
  assert.equal(anonymousCalendar.status, 401);
  assert.equal((await anonymousCalendar.json()).error.code, 'SESSION_REQUIRED');

  const forbiddenCalendar = await requestJson(base, 'GET', '/api/v1/bookings', floorSession.cookie);
  assert.equal(forbiddenCalendar.status, 403);
  assert.equal(forbiddenCalendar.body.error.code, 'FORBIDDEN');

  const forbiddenDetail = await requestJson(
    base,
    'GET',
    `/api/v1/bookings/${created.body.id}`,
    floorSession.cookie,
  );
  assert.equal(forbiddenDetail.status, 403);
  assert.equal(forbiddenDetail.body.error.code, 'FORBIDDEN');

  // --- 11. Staff detail carries the representative contact and the room identity ---
  const calendarDetail = await requestJson(
    base,
    'GET',
    `/api/v1/bookings/${created.body.id}`,
    salesSession.cookie,
  );
  assert.equal(calendarDetail.status, 200, JSON.stringify(calendarDetail.body));
  assert.equal(calendarDetail.body.id, created.body.id);
  assert.equal(calendarDetail.body.bookingCode, bookingCodeFor(created.body.id));
  assert.equal(calendarDetail.body.contactName, 'Guest Representative');
  assert.equal(calendarDetail.body.phone, '84900000001');
  assert.equal(calendarDetail.body.roomId, roomA.id);
  assert.equal(calendarDetail.body.roomCode, 'R201');
  assert.equal(calendarDetail.body.roomName, 'Room R201');
  assert.equal(calendarDetail.body.status, 'HELD');
  assert.equal(
    calendarDetail.body.expectedCheckinAt,
    vietnamInstant(tomorrow, '08:00').toISOString(),
  );
  assert.equal(
    calendarDetail.body.expectedCheckoutAt,
    vietnamInstant(tomorrow, '09:30').toISOString(),
  );

  const missingDetail = await requestJson(
    base,
    'GET',
    '/api/v1/bookings/999999',
    salesSession.cookie,
  );
  assert.equal(missingDetail.status, 404);
  assert.equal(missingDetail.body.error.code, 'BOOKING_NOT_FOUND');

  // --- 12. Staff calendar filters, stable ordering, and paging ---
  const calendar = (query: string) =>
    requestJson(base, 'GET', `/api/v1/bookings?${query}`, salesSession.cookie);
  const dayAfter = vietnamDate(new Date(Date.now() + 2 * MILLISECONDS_PER_DAY));
  const dayFour = vietnamDate(new Date(Date.now() + 4 * MILLISECONDS_PER_DAY));

  const dayAfterBooking = await seedCalendarBooking(db, {
    roomId: roomA.id,
    startsAt: vietnamInstant(dayAfter, '10:00'),
    endsAt: vietnamInstant(dayAfter, '11:00'),
    status: 'HELD',
    phone: '84977700001',
    contactName: 'Day After Guest',
  });
  const cancelledBooking = await seedCalendarBooking(db, {
    roomId: roomA.id,
    startsAt: vietnamInstant(tomorrow, '12:00'),
    endsAt: vietnamInstant(tomorrow, '13:00'),
    status: 'CANCELLED',
    phone: '84977700002',
    contactName: 'Cancelled Guest',
  });
  const noShowBooking = await seedCalendarBooking(db, {
    roomId: roomA.id,
    startsAt: vietnamInstant(tomorrow, '13:00'),
    endsAt: vietnamInstant(tomorrow, '14:00'),
    status: 'NO_SHOW',
    phone: '84977700003',
    contactName: 'No Show Guest',
  });

  const roomPage = await calendar(`roomId=${roomA.id}&pageSize=50`);
  assert.equal(roomPage.status, 200, JSON.stringify(roomPage.body));
  assert.ok(roomPage.body.items.every((item: { roomId: number }) => item.roomId === roomA.id));
  assert.equal(
    roomPage.body.pagination.totalItems,
    await db.roomBooking.count({ where: { roomId: roomA.id } }),
  );
  assert.equal(
    roomPage.body.pagination.totalPages,
    Math.ceil(roomPage.body.pagination.totalItems / 50),
  );

  // Each date boundary is optional and independent; the stay's opening day selects it.
  const dayAfterPage = await calendar(
    `roomId=${roomA.id}&fromDate=${dayAfter}&toDate=${dayAfter}&pageSize=50`,
  );
  assert.deepEqual(
    dayAfterPage.body.items.map((item: { id: number }) => item.id),
    [dayAfterBooking.id],
  );
  assert.equal(dayAfterPage.body.pagination.totalItems, 1);

  const tomorrowPage = await calendar(
    `roomId=${roomA.id}&fromDate=${tomorrow}&toDate=${tomorrow}&pageSize=50`,
  );
  const tomorrowIds: number[] = tomorrowPage.body.items.map((item: { id: number }) => item.id);
  assert.ok(tomorrowIds.includes(created.body.id));
  assert.equal(tomorrowIds.includes(dayAfterBooking.id), false);
  assert.equal(tomorrowPage.body.pagination.totalItems, tomorrowIds.length);

  const openStartPage = await calendar(`roomId=${roomA.id}&fromDate=${dayAfter}&pageSize=50`);
  assert.deepEqual(
    openStartPage.body.items.map((item: { id: number }) => item.id),
    [dayAfterBooking.id],
  );
  const openEndPage = await calendar(`roomId=${roomA.id}&toDate=${tomorrow}&pageSize=50`);
  assert.equal(openEndPage.body.pagination.totalItems, tomorrowIds.length);

  // A status filter composes with the range and room filters before paging.
  const cancelledPage = await calendar(`roomId=${roomA.id}&status=CANCELLED&pageSize=50`);
  assert.deepEqual(
    cancelledPage.body.items.map((item: { id: number }) => item.id),
    [cancelledBooking.id],
  );
  const heldPage = await calendar(`roomId=${roomA.id}&status=HELD&pageSize=50`);
  assert.ok(heldPage.body.items.every((item: { status: string }) => item.status === 'HELD'));
  const heldIds = new Set(heldPage.body.items.map((item: { id: number }) => item.id));
  assert.equal(heldIds.has(cancelledBooking.id), false);
  assert.equal(heldIds.has(noShowBooking.id), false);
  assert.equal(
    heldPage.body.pagination.totalItems,
    await db.roomBooking.count({ where: { roomId: roomA.id, status: 'HELD' } }),
  );

  const composedPage = await calendar(
    `roomId=${roomA.id}&status=HELD&fromDate=${tomorrow}&toDate=${tomorrow}&pageSize=50`,
  );
  assert.ok(
    composedPage.body.items.every(
      (item: { roomId: number; status: string }) =>
        item.roomId === roomA.id && item.status === 'HELD',
    ),
  );
  assert.equal(
    composedPage.body.pagination.totalItems,
    await db.roomBooking.count({
      where: {
        roomId: roomA.id,
        status: 'HELD',
        expectedCheckinAt: { lt: vietnamInstant(dayAfter, '00:00') },
        expectedCheckoutAt: { gt: vietnamInstant(tomorrow, '00:00') },
      },
    }),
  );

  // The calendar orders by booked start, then booking ID, so equal starts stay stable.
  const allPage = await calendar('pageSize=50');
  assert.equal(allPage.status, 200, JSON.stringify(allPage.body));
  const orderedItems: { id: number; at: string }[] = allPage.body.items.map(
    (item: { id: number; expectedCheckinAt: string }) => ({
      id: item.id,
      at: item.expectedCheckinAt,
    }),
  );
  for (let index = 1; index < orderedItems.length; index += 1) {
    const previous = orderedItems[index - 1];
    const current = orderedItems[index];
    assert.ok(
      previous.at < current.at || (previous.at === current.at && previous.id < current.id),
      `unstable order at index ${index}`,
    );
  }

  const firstSlice = await calendar(`roomId=${roomA.id}&page=1&pageSize=2`);
  const secondSlice = await calendar(`roomId=${roomA.id}&page=2&pageSize=2`);
  const pagedIds = [...firstSlice.body.items, ...secondSlice.body.items].map(
    (item: { id: number }) => item.id,
  );
  assert.deepEqual(
    pagedIds,
    roomPage.body.items.slice(0, 4).map((item: { id: number }) => item.id),
  );
  assert.equal(new Set(pagedIds).size, pagedIds.length);
  assert.equal(firstSlice.body.pagination.totalItems, roomPage.body.pagination.totalItems);
  assert.equal(secondSlice.body.pagination.totalItems, roomPage.body.pagination.totalItems);

  // A page past the end keeps the filtered totals and returns no rows.
  const pastEnd = await calendar(`roomId=${roomA.id}&page=99`);
  assert.deepEqual(pastEnd.body.items, []);
  assert.equal(pastEnd.body.pagination.page, 99);
  assert.equal(pastEnd.body.pagination.totalItems, roomPage.body.pagination.totalItems);
  assert.equal(
    pastEnd.body.pagination.totalPages,
    Math.ceil(roomPage.body.pagination.totalItems / 10),
  );

  // --- 13. No public response in this suite carries a representative contact ---
  const publicCalendar = await fetch(
    `${base}/api/v1/public/rooms/availability?date=${tomorrow}&guestCount=2&pageSize=50`,
  );
  assert.equal(publicCalendar.status, 200);
  const publicBody = await publicCalendar.json();
  for (const banned of [
    'bookingCode',
    'bookingId',
    'busyIntervals',
    'contactName',
    'email',
    'phone',
    'status',
  ]) {
    assert.equal(hasKey(publicBody, banned), false, banned);
  }
  const publicSerialised = JSON.stringify(publicBody);
  for (const contact of [
    'Guest Representative',
    '84900000001',
    '84977700001',
    '84977700002',
  ]) {
    assert.equal(publicSerialised.includes(contact), false, contact);
  }

  // --- 14. Count and page rows share one snapshot ---
  // Gated on the real count read: the list pauses after counting, another session inserts a
  // booking into the same filtered set, and the page must still answer from the first snapshot.
  const roomSnapshot = await createRoom('R214', 4, 60_000, 30);
  const anchorBooking = await seedCalendarBooking(db, {
    roomId: roomSnapshot.id,
    startsAt: vietnamInstant(dayFour, '09:00'),
    endsAt: vietnamInstant(dayFour, '10:00'),
    status: 'HELD',
    phone: '84977700010',
    contactName: 'Snapshot Anchor',
  });
  let releaseCountGate!: () => void;
  const countGate = new Promise<void>((resolve) => {
    releaseCountGate = resolve;
  });
  let signalCounted!: () => void;
  const counted = new Promise<void>((resolve) => {
    signalCounted = resolve;
  });
  let armedCounts = 0;

  function armListCountSnapshot(tx: Transaction) {
    return new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== 'roomBooking') return Reflect.get(target, prop, receiver);
        const model = Reflect.get(target, prop, receiver) as {
          count: (args: unknown) => Promise<number>;
        };
        return new Proxy(model, {
          get(modelTarget, modelProp) {
            if (modelProp !== 'count') return Reflect.get(modelTarget, modelProp);
            return async (args: unknown) => {
              const totalItems = await modelTarget.count(args);
              armedCounts += 1;
              signalCounted();
              await countGate;
              return totalItems;
            };
          },
        });
      },
    });
  }

  const snapshotQuery = `/api/v1/bookings?roomId=${roomSnapshot.id}&fromDate=${dayFour}&toDate=${dayFour}&pageSize=10`;
  let snapshotResponse: Awaited<ReturnType<typeof requestJson>> | undefined;
  let insertedBooking: { id: number } | undefined;
  await withArmedTransactions(armListCountSnapshot, async () => {
    const worker = requestJson(base, 'GET', snapshotQuery, salesSession.cookie);
    await waitForLockPoint(counted, worker, 'staff calendar count read');
    insertedBooking = await seedCalendarBooking(db, {
      roomId: roomSnapshot.id,
      startsAt: vietnamInstant(dayFour, '11:00'),
      endsAt: vietnamInstant(dayFour, '12:00'),
      status: 'HELD',
      phone: '84977700011',
      contactName: 'Snapshot Insert',
    });
    releaseCountGate();
    snapshotResponse = await worker;
  });

  if (!snapshotResponse || !insertedBooking) {
    throw new Error('staff calendar snapshot request was not started');
  }
  const snapshotPage = snapshotResponse;
  const snapshotInsert = insertedBooking;
  assert.equal(armedCounts, 1);
  assert.equal(snapshotPage.body.pagination.totalItems, 1);
  assert.deepEqual(
    snapshotPage.body.items.map((item: { id: number }) => item.id),
    [anchorBooking.id],
  );
  assert.equal(
    snapshotPage.body.items.some((item: { id: number }) => item.id === snapshotInsert.id),
    false,
    'the page rows must come from the same snapshot as the count',
  );

  // --- 15. Staff cancellation: mandatory reason, freed interval, audit, idempotence ---
  const roomCancel = await createRoom('R215', 4, 60_000, 30);
  const roomRefuse = await createRoom('R216', 4, 60_000, 30);
  const roomGraceInside = await createRoom('R217', 4, 60_000, 30);
  const roomDue = await createRoom('R218', 4, 60_000, 30);
  const roomConfigured = await createRoom('R219', 4, 60_000, 30);

  const readBooking = (cookie: string, id: number) =>
    requestJson(base, 'GET', `/api/v1/bookings/${id}`, cookie);
  const cancelStaffBooking = (cookie: string, id: number, body: unknown) =>
    requestJson(base, 'POST', `/api/v1/bookings/${id}/cancel`, cookie, body);
  const markStaffNoShow = (cookie: string, id: number) =>
    requestJson(base, 'POST', `/api/v1/bookings/${id}/no-show`, cookie);
  /** Audit rows that belong to exactly this booking, not to any other row of the same action. */
  const auditsFor = async (
    action: 'BOOKING_CANCELLED' | 'BOOKING_HOLD_RELEASED',
    bookingId: number,
  ) => {
    const rows = await db.auditLog.findMany({
      where: { action, entityType: 'room_bookings' },
      orderBy: { id: 'asc' },
    });
    return rows.filter(
      (row) => (row.entityKey as { id?: number } | null)?.id === bookingId,
    );
  };

  const cancellable = await book(
    salesSession.cookie,
    bookingBody(roomCancel.id, { startTime: '09:00', endTime: '10:00' }, { phone: '0900000040' }),
  );
  assert.equal(cancellable.status, 201, JSON.stringify(cancellable.body));
  assert.deepEqual(
    (await readBooking(salesSession.cookie, cancellable.body.id)).body.allowedActions,
    ['CANCEL'],
  );

  const missingCancel = await cancelStaffBooking(salesSession.cookie, 999_999, {
    reason: 'Not here',
  });
  assert.equal(missingCancel.status, 404);
  assert.equal(missingCancel.body.error.code, 'BOOKING_NOT_FOUND');
  const missingNoShow = await markStaffNoShow(salesSession.cookie, 999_999);
  assert.equal(missingNoShow.status, 404);
  assert.equal(missingNoShow.body.error.code, 'BOOKING_NOT_FOUND');

  const forbiddenCancel = await cancelStaffBooking(
    floorSession.cookie,
    cancellable.body.id,
    { reason: 'Guest called to cancel' },
  );
  assert.equal(forbiddenCancel.status, 403);
  assert.equal(forbiddenCancel.body.error.code, 'FORBIDDEN');

  const reasonlessCancel = await cancelStaffBooking(
    salesSession.cookie,
    cancellable.body.id,
    {},
  );
  assert.equal(reasonlessCancel.status, 400);
  assert.equal(reasonlessCancel.body.error.code, 'INVALID_INPUT');
  const blankReasonCancel = await cancelStaffBooking(
    salesSession.cookie,
    cancellable.body.id,
    { reason: '   ' },
  );
  assert.equal(blankReasonCancel.status, 400);
  assert.equal(blankReasonCancel.body.error.code, 'INVALID_INPUT');
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: cancellable.body.id } })).status,
    'HELD',
    'a rejected cancellation leaves the hold untouched',
  );

  const cancelled = await cancelStaffBooking(salesSession.cookie, cancellable.body.id, {
    reason: '  Guest called to cancel  ',
  });
  assert.equal(cancelled.status, 200, JSON.stringify(cancelled.body));
  assert.equal(cancelled.body.status, 'CANCELLED');
  assert.equal(cancelled.body.bookingCode, bookingCodeFor(cancellable.body.id));
  assert.deepEqual(cancelled.body.allowedActions, []);

  const cancelAudits = await auditsFor('BOOKING_CANCELLED', cancellable.body.id);
  assert.equal(cancelAudits.length, 1);
  assert.equal(cancelAudits[0].employeeId, sales.id);
  const cancelDetails = cancelAudits[0].details as {
    before?: unknown;
    after?: unknown;
    reason?: string;
  } | null;
  assert.deepEqual(cancelDetails?.before, { status: 'HELD' });
  assert.deepEqual(cancelDetails?.after, { status: 'CANCELLED' });
  assert.equal(cancelDetails?.reason, 'Guest called to cancel');

  // The released interval accepts another guest immediately.
  const rebooked = await book(
    secondSalesSession.cookie,
    bookingBody(roomCancel.id, { startTime: '09:00', endTime: '10:00' }, { phone: '0900000041' }),
  );
  assert.equal(rebooked.status, 201, JSON.stringify(rebooked.body));

  // A repeated cancellation answers with the already-cancelled booking and writes no second audit.
  const repeatedCancel = await cancelStaffBooking(
    salesSession.cookie,
    cancellable.body.id,
    { reason: 'Second attempt' },
  );
  assert.equal(repeatedCancel.status, 200, JSON.stringify(repeatedCancel.body));
  assert.equal(repeatedCancel.body.status, 'CANCELLED');
  assert.equal((await auditsFor('BOOKING_CANCELLED', cancellable.body.id)).length, 1);
  const cancelledNoShow = await markStaffNoShow(salesSession.cookie, cancellable.body.id);
  assert.equal(cancelledNoShow.status, 409);
  assert.equal(cancelledNoShow.body.error.code, 'BOOKING_NOT_CANCELLABLE');

  // --- 16. Checked-in stays and their active rental are never touched by either action ---
  const checkedInBooking = await db.roomBooking.create({
    data: {
      roomId: roomRefuse.id,
      contactName: 'Checked In Guest',
      phone: '84900000050',
      guestCount: 2,
      channel: 'STAFF_ASSISTED',
      status: 'CHECKED_IN',
      expectedCheckinAt: vietnamInstant(tomorrow, '10:00'),
      expectedCheckoutAt: vietnamInstant(tomorrow, '11:00'),
    },
  });
  const activeRental = await db.roomRental.create({
    data: {
      roomId: roomRefuse.id,
      roomBookingId: checkedInBooking.id,
      contactName: 'Checked In Guest',
      phone: '84900000050',
      guestCount: 2,
      checkedInAt: vietnamInstant(tomorrow, '10:00'),
      expectedCheckoutAt: vietnamInstant(tomorrow, '11:00'),
      hourlyRate: 60_000,
      minimumDurationMinutes: 30,
      roundingMinutes: 15,
    },
  });
  assert.deepEqual(
    (await readBooking(salesSession.cookie, checkedInBooking.id)).body.allowedActions,
    [],
  );
  for (const refused of [
    await cancelStaffBooking(salesSession.cookie, checkedInBooking.id, {
      reason: 'Too late',
    }),
    await markStaffNoShow(salesSession.cookie, checkedInBooking.id),
  ]) {
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, 'BOOKING_NOT_CANCELLABLE');
  }
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: checkedInBooking.id } })).status,
    'CHECKED_IN',
  );
  assert.equal(
    (await db.roomRental.findUniqueOrThrow({ where: { id: activeRental.id } })).checkedOutAt,
    null,
  );
  assert.equal((await auditsFor('BOOKING_HOLD_RELEASED', checkedInBooking.id)).length, 0);

  // --- 17. No-show is refused inside the configured hold grace ---
  const insideGraceHold = await seedCalendarBooking(db, {
    roomId: roomGraceInside.id,
    startsAt: new Date(Date.now() - 10 * 60_000),
    endsAt: new Date(Date.now() + 50 * 60_000),
    status: 'HELD',
    phone: '84900000060',
    contactName: 'Inside Grace Guest',
  });
  assert.deepEqual(
    (await readBooking(salesSession.cookie, insideGraceHold.id)).body.allowedActions,
    ['CANCEL'],
  );
  const earlyNoShow = await markStaffNoShow(salesSession.cookie, insideGraceHold.id);
  assert.equal(earlyNoShow.status, 409);
  assert.equal(earlyNoShow.body.error.code, 'BOOKING_NOT_CANCELLABLE');
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: insideGraceHold.id } })).status,
    'HELD',
  );
  assert.equal((await auditsFor('BOOKING_HOLD_RELEASED', insideGraceHold.id)).length, 0);

  // --- 18. Past the hold deadline the booking becomes NO_SHOW with one release audit ---
  const dueStart = new Date(Date.now() - 2 * 60 * 60_000);
  const dueEnd = new Date(Date.now() - 60 * 60_000);
  const dueHold = await seedCalendarBooking(db, {
    roomId: roomDue.id,
    startsAt: dueStart,
    endsAt: dueEnd,
    status: 'HELD',
    phone: '84900000061',
    contactName: 'Due Hold Guest',
  });
  assert.deepEqual(
    (await readBooking(salesSession.cookie, dueHold.id)).body.allowedActions,
    ['CANCEL', 'MARK_NO_SHOW'],
  );
  const forbiddenNoShow = await markStaffNoShow(floorSession.cookie, dueHold.id);
  assert.equal(forbiddenNoShow.status, 403);
  assert.equal(forbiddenNoShow.body.error.code, 'FORBIDDEN');

  const released = await markStaffNoShow(salesSession.cookie, dueHold.id);
  assert.equal(released.status, 200, JSON.stringify(released.body));
  assert.equal(released.body.status, 'NO_SHOW');
  assert.deepEqual(released.body.allowedActions, []);
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: dueHold.id } })).status,
    'NO_SHOW',
  );
  const releaseAudits = await auditsFor('BOOKING_HOLD_RELEASED', dueHold.id);
  assert.equal(releaseAudits.length, 1);
  assert.equal(releaseAudits[0].employeeId, sales.id);
  const releaseDetails = releaseAudits[0].details as {
    before?: unknown;
    after?: unknown;
    holdGraceMinutes?: number;
  } | null;
  assert.deepEqual(releaseDetails?.before, { status: 'HELD' });
  assert.deepEqual(releaseDetails?.after, { status: 'NO_SHOW' });
  assert.equal(releaseDetails?.holdGraceMinutes, 45);
  // The hold already stopped blocking at the deadline; the release persists that as NO_SHOW so
  // no later booking can revive it, and the interval stays free.
  assert.equal(
    await transaction((tx) =>
      hasRoomIntervalConflict(tx, roomDue.id, { start: dueStart, end: dueEnd }, new Date()),
    ),
    false,
  );
  const secondNoShow = await markStaffNoShow(salesSession.cookie, dueHold.id);
  assert.equal(secondNoShow.status, 409);
  assert.equal(secondNoShow.body.error.code, 'BOOKING_NOT_CANCELLABLE');
  assert.equal((await auditsFor('BOOKING_HOLD_RELEASED', dueHold.id)).length, 1);

  // --- 19. The deadline guard reads the configured hold grace, not a fixed duration ---
  const configuredStart = new Date(Date.now() - 50 * 60_000);
  const configuredHold = await seedCalendarBooking(db, {
    roomId: roomConfigured.id,
    startsAt: configuredStart,
    endsAt: new Date(configuredStart.getTime() + 60 * 60_000),
    status: 'HELD',
    phone: '84900000062',
    contactName: 'Configured Grace Guest',
  });
  // The default grace is 45 minutes, so this start is already past the deadline.
  assert.deepEqual(
    (await readBooking(salesSession.cookie, configuredHold.id)).body.allowedActions,
    ['CANCEL', 'MARK_NO_SHOW'],
  );
  await db.systemSetting.upsert({
    where: { key: BOOKING_HOLD_GRACE_SETTING_KEY },
    create: { key: BOOKING_HOLD_GRACE_SETTING_KEY, value: '120' },
    update: { value: '120' },
  });
  try {
    assert.deepEqual(
      (await readBooking(salesSession.cookie, configuredHold.id)).body.allowedActions,
      ['CANCEL'],
    );
    const graceRefused = await markStaffNoShow(salesSession.cookie, configuredHold.id);
    assert.equal(graceRefused.status, 409);
    assert.equal(graceRefused.body.error.code, 'BOOKING_NOT_CANCELLABLE');
    assert.equal(
      (await db.roomBooking.findUniqueOrThrow({ where: { id: configuredHold.id } })).status,
      'HELD',
    );
  } finally {
    await db.systemSetting.delete({ where: { key: BOOKING_HOLD_GRACE_SETTING_KEY } });
  }
  const graceReleased = await markStaffNoShow(salesSession.cookie, configuredHold.id);
  assert.equal(graceReleased.status, 200, JSON.stringify(graceReleased.body));
  assert.equal(graceReleased.body.status, 'NO_SHOW');
  assert.equal((await auditsFor('BOOKING_HOLD_RELEASED', configuredHold.id)).length, 1);

  // --- 20. The reusable batch release serves the ticket 08 sweep: one audit per release, no
  // second effect on a rerun, and no touch of a hold inside grace or a checked-in stay ---
  const roomBatch = await createRoom('R220', 4, 60_000, 30);
  const batchStart = new Date(Date.now() - 3 * 60 * 60_000);
  const batchBooking = (phone: string, startsAt: Date, status: RoomBookingStatusValue) =>
    seedCalendarBooking(db, {
      roomId: roomBatch.id,
      startsAt,
      endsAt: new Date(startsAt.getTime() + 60 * 60_000),
      status,
      phone,
      contactName: `Batch ${phone}`,
    });
  const firstDue = await batchBooking('84900000070', batchStart, 'HELD');
  const secondDue = await batchBooking('84900000071', batchStart, 'HELD');
  const batchInsideGrace = await batchBooking(
    '84900000072',
    new Date(Date.now() - 10 * 60_000),
    'HELD',
  );
  const batchCheckedIn = await batchBooking('84900000073', batchStart, 'CHECKED_IN');
  const batchIds = [
    firstDue.id,
    secondDue.id,
    batchInsideGrace.id,
    batchCheckedIn.id,
  ];

  const firstSweep = await transaction((tx) =>
    releaseDueHeldBookings(tx, { bookingIds: batchIds }),
  );
  assert.deepEqual(
    firstSweep.map(({ booking, applied }) => [booking.id, applied]),
    [
      [firstDue.id, true],
      [secondDue.id, true],
      [batchInsideGrace.id, false],
      [batchCheckedIn.id, false],
    ],
  );
  const storedBatch = await db.roomBooking.findMany({
    where: { id: { in: batchIds } },
    orderBy: { id: 'asc' },
    select: { id: true, status: true },
  });
  assert.deepEqual(
    storedBatch.map(({ id, status }) => [id, status]),
    [
      [firstDue.id, 'NO_SHOW'],
      [secondDue.id, 'NO_SHOW'],
      [batchInsideGrace.id, 'HELD'],
      [batchCheckedIn.id, 'CHECKED_IN'],
    ],
  );
  assert.equal((await auditsFor('BOOKING_HOLD_RELEASED', firstDue.id)).length, 1);
  assert.equal((await auditsFor('BOOKING_HOLD_RELEASED', secondDue.id)).length, 1);
  assert.equal((await auditsFor('BOOKING_HOLD_RELEASED', batchInsideGrace.id)).length, 0);
  assert.equal((await auditsFor('BOOKING_HOLD_RELEASED', batchCheckedIn.id)).length, 0);

  // A second sweep run applies nothing and adds no audit row.
  const secondSweep = await transaction((tx) =>
    releaseDueHeldBookings(tx, { bookingIds: batchIds }),
  );
  assert.deepEqual(
    secondSweep.map(({ applied }) => applied),
    [false, false, false, false],
  );
  assert.equal((await auditsFor('BOOKING_HOLD_RELEASED', firstDue.id)).length, 1);
  assert.equal((await auditsFor('BOOKING_HOLD_RELEASED', secondDue.id)).length, 1);
});
