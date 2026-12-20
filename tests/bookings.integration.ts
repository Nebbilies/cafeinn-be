import assert from 'node:assert/strict';
import test from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { createApp } from '../src/app.ts';
import { MILLISECONDS_PER_DAY } from '../src/common/constants/time.constants.ts';
import { vietnamDate } from '../src/common/utils/time-interval.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import { type Transaction, transaction } from '../src/database/transaction.ts';
import type { Prisma } from '../src/generated/prisma/client.ts';
import { hashPassword } from '../src/modules/auth/auth-password.ts';
import {
  BOOKING_HOLD_GRACE_SETTING_KEY,
  type RoomBookingStatusValue,
} from '../src/modules/bookings/bookings.constants.ts';
import { bookingCodeFor } from '../src/modules/bookings/utils/booking-code.ts';
import { lockRoomBookingCreation } from '../src/modules/bookings/bookings.repository.ts';
import { hasRoomIntervalConflict } from '../src/modules/rooms/rooms.public.ts';
import { releaseDueHeldBookings } from '../src/modules/bookings/bookings.public.ts';
import {
  bookingAudits,
  createRoom,
  gate,
  gatedSignal,
  raceAtBookingWriteLock,
  vietnamInstant,
  type RoomInput,
} from './support/bookings-fixture.ts';
import {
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

const ROOM_DEFAULTS: Omit<RoomInput, 'code'> = {
  capacity: 4,
  hourlyRate: 60_000,
  minimumDurationMinutes: 30,
};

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

type ListCountProbe = {
  matched: number;
  signal: () => void;
  gate: Promise<void>;
};

/** Transaction proxy that parks the staff calendar count until a booking is inserted behind it. */
function armListCountSnapshot(probe: ListCountProbe) {
  return (tx: Transaction) =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== '$queryRaw') return Reflect.get(target, prop, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const result = await target.$queryRaw(strings, ...values);
          if (strings[0].includes('SELECT COUNT(*) AS total')) {
            probe.matched += 1;
            probe.signal();
            await probe.gate;
          }
          return result;
        };
      },
    });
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

  const roomA = await createRoom(base, managerSession.cookie, {
    code: 'R201',
    ...ROOM_DEFAULTS,
    minimumDurationMinutes: 60,
  });
  const roomSmall = await createRoom(base, managerSession.cookie, {
    code: 'R202',
    ...ROOM_DEFAULTS,
    capacity: 2,
  });
  const roomHeld = await createRoom(base, managerSession.cookie, { code: 'R203', ...ROOM_DEFAULTS });
  const roomCheckedIn = await createRoom(base, managerSession.cookie, { code: 'R204', ...ROOM_DEFAULTS });
  const roomRental = await createRoom(base, managerSession.cookie, { code: 'R205', ...ROOM_DEFAULTS });
  const roomStale = await createRoom(base, managerSession.cookie, { code: 'R206', ...ROOM_DEFAULTS });
  const roomIdentity = await createRoom(base, managerSession.cookie, { code: 'R207', ...ROOM_DEFAULTS });
  const roomIdentityTwo = await createRoom(base, managerSession.cookie, { code: 'R208', ...ROOM_DEFAULTS });
  const roomRace = await createRoom(base, managerSession.cookie, { code: 'R209', ...ROOM_DEFAULTS });
  const roomCrossA = await createRoom(base, managerSession.cookie, { code: 'R210', ...ROOM_DEFAULTS });
  const roomCrossB = await createRoom(base, managerSession.cookie, { code: 'R211', ...ROOM_DEFAULTS });
  const roomMaintenance = await createRoom(base, managerSession.cookie, { code: 'R212', ...ROOM_DEFAULTS });
  const roomDeleted = await createRoom(base, managerSession.cookie, { code: 'R213', ...ROOM_DEFAULTS });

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
  assert.deepEqual(created.body.allowedActions, ['CANCEL']);
  assert.equal(created.body.checkInBlocker, 'TOO_EARLY');
  assert.equal(created.body.rental, null);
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
  const raceInterval = { startTime: '19:00', endTime: '20:00' };
  const roomRaceResult = await raceAtBookingWriteLock({
    first: () => book(
      managerSession.cookie,
      bookingBody(roomRace.id, raceInterval, { phone: '0900000020' }),
    ),
    second: () => book(
      salesSession.cookie,
      bookingBody(roomRace.id, raceInterval, { phone: '0900000021' }),
    ),
    firstLabel: 'first same-room booking attempt',
    secondLabel: 'second same-room booking attempt',
  });
  assert.equal(roomRaceResult.first.status, 201, JSON.stringify(roomRaceResult.first.body));
  assert.equal(roomRaceResult.second.status, 409, JSON.stringify(roomRaceResult.second.body));
  assert.equal(roomRaceResult.second.body.error.code, 'BOOKING_SLOT_TAKEN');
  assert.equal(roomRaceResult.matched, 2);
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
  // Both workers share a normalized phone and acquire the same creation row.
  const identityInterval = { startTime: '21:00', endTime: '22:00' };
  const identityRace = await raceAtBookingWriteLock({
    first: () =>
      book(
        managerSession.cookie,
        bookingBody(roomCrossA.id, identityInterval, { phone: '0912345678' }),
      ),
    second: () =>
      book(
        secondSalesSession.cookie,
        bookingBody(roomCrossB.id, identityInterval, { phone: '+84 91 234 5678' }),
      ),
    firstLabel: 'first cross-room booking attempt',
    secondLabel: 'second cross-room booking attempt',
  });
  assert.deepEqual(
    [identityRace.first.status, identityRace.second.status].sort(
      (left, right) => left - right,
    ),
    [201, 409],
  );
  const identityConflict =
    identityRace.first.status === 409 ? identityRace.first.body : identityRace.second.body;
  assert.equal(identityConflict.error.code, 'CUSTOMER_BOOKING_CONFLICT');
  assert.equal(identityRace.matched, 2);
  assert.equal(
    await db.roomBooking.count({
      where: {
        roomId: { in: [roomCrossA.id, roomCrossB.id] },
        expectedCheckinAt: vietnamInstant(tomorrow, identityInterval.startTime),
      },
    }),
    1,
  );
  // The previous transactions released the row and adjacent intervals remain bookable.
  const afterRace = await book(
    secondSalesSession.cookie,
    bookingBody(roomCrossB.id, { startTime: '22:00', endTime: '22:30' }, { phone: '0912345678' }),
  );
  assert.equal(afterRace.status, 201, JSON.stringify(afterRace.body));

  // --- 9. A held creation row bounds contention and rolls back cleanly ---
  const stuckPhone = '0999000009';
  const stuckLockGate = gate();
  const stuckLockHeld = gatedSignal();
  const stuckHolder = transaction(async (tx) => {
    await lockRoomBookingCreation(tx);
    stuckLockHeld.signal();
    await stuckLockGate.opened;
    throw new Error('Roll back the test holder.');
  });
  const blockedPayload = bookingBody(
    roomCrossA.id, { startTime: '22:30', endTime: '23:00' }, { phone: stuckPhone },
  );
  try {
    await waitForLockPoint(stuckLockHeld.reached, stuckHolder, 'creation lock holder');
    const startedAt = Date.now();
    const blocked = await book(salesSession.cookie, blockedPayload);
    const elapsedMs = Date.now() - startedAt;
    assert.equal(blocked.status, 409, JSON.stringify(blocked.body));
    assert.equal(blocked.body.error.code, 'BOOKING_CONFLICT');
    assert.ok(elapsedMs >= 950 && elapsedMs < 5_000, `bounded retry took ${elapsedMs} ms`);
    assert.equal(await db.roomBooking.count({ where: { phone: '84999000009' } }), 0);
  } finally {
    stuckLockGate.release();
    await Promise.allSettled([stuckHolder]);
  }
  const afterRollbackLock = await book(salesSession.cookie, blockedPayload);
  assert.equal(afterRollbackLock.status, 201, JSON.stringify(afterRollbackLock.body));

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

  const searchMatch = await seedCalendarBooking(db, {
    roomId: roomA.id,
    startsAt: vietnamInstant(dayFour, '15:00'),
    endsAt: vietnamInstant(dayFour, '16:00'),
    status: 'HELD',
    phone: '84911981234',
    contactName: 'Đặng Mỹ 100%',
  });
  const secondSearchMatch = await seedCalendarBooking(db, {
    roomId: roomA.id,
    startsAt: vietnamInstant(dayFour, '15:00'),
    endsAt: vietnamInstant(dayFour, '16:00'),
    status: 'HELD',
    phone: '84911981235',
    contactName: 'Đặng Mỹ 100x',
  });
  for (const [query, expected] of [
    ['search=dang+my&sort=start-desc&pageSize=1', secondSearchMatch.id],
    ['search=dang+my&sort=start-desc&pageSize=1&page=2', searchMatch.id],
    ['search=dang+my&sort=start-asc&pageSize=1', searchMatch.id],
    ['search=dang+my&sort=code-desc&pageSize=1', secondSearchMatch.id],
    ['search=dang+my&sort=code-asc&pageSize=1', searchMatch.id],
  ] as const) {
    const result = await calendar(`roomId=${roomA.id}&status=HELD&${query}`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.equal(result.body.pagination.totalItems, 2, query);
    assert.equal(result.body.items[0].id, expected, query);
  }
  for (const search of [bookingCodeFor(searchMatch.id), '0911981234', '100%']) {
    const result = await calendar(`roomId=${roomA.id}&search=${encodeURIComponent(search)}`);
    assert.equal(result.status, 200, JSON.stringify(result.body));
    assert.deepEqual(result.body.items.map(({ id }: { id: number }) => id), [searchMatch.id], search);
  }
  for (const prefix of ['0911981', '+84 (0) 911981']) {
    const phonePrefix = await calendar(`roomId=${roomA.id}&search=${encodeURIComponent(prefix)}&sort=code-asc`);
    assert.equal(phonePrefix.status, 200, JSON.stringify(phonePrefix.body));
    assert.deepEqual(
      phonePrefix.body.items.map(({ id }: { id: number }) => id),
      [searchMatch.id, secondSearchMatch.id],
      prefix,
    );
  }
  const byRoom = await calendar(`roomId=${roomA.id}&search=${roomA.code}`);
  assert.equal(byRoom.status, 200, JSON.stringify(byRoom.body));
  assert.ok(byRoom.body.items.some(({ roomId }: { roomId: number }) => roomId === roomA.id));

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
  const roomSnapshot = await createRoom(base, managerSession.cookie, {
    code: 'R214',
    ...ROOM_DEFAULTS,
  });
  const anchorBooking = await seedCalendarBooking(db, {
    roomId: roomSnapshot.id,
    startsAt: vietnamInstant(dayFour, '09:00'),
    endsAt: vietnamInstant(dayFour, '10:00'),
    status: 'HELD',
    phone: '84977700010',
    contactName: 'Snapshot Anchor',
  });
  const countGate = gate();
  const counted = gatedSignal();
  const countProbe: ListCountProbe = {
    matched: 0,
    signal: counted.signal,
    gate: countGate.opened,
  };

  const snapshotQuery = `/api/v1/bookings?roomId=${roomSnapshot.id}&fromDate=${dayFour}&toDate=${dayFour}&pageSize=10`;
  let snapshotWorker: ReturnType<typeof requestJson> | undefined;
  let insertedBooking: { id: number } | undefined;
  try {
    await withArmedTransactions(armListCountSnapshot(countProbe), async () => {
      snapshotWorker = requestJson(base, 'GET', snapshotQuery, salesSession.cookie);
      await waitForLockPoint(counted.reached, snapshotWorker, 'staff calendar count read');
      insertedBooking = await seedCalendarBooking(db, {
        roomId: roomSnapshot.id,
        startsAt: vietnamInstant(dayFour, '11:00'),
        endsAt: vietnamInstant(dayFour, '12:00'),
        status: 'HELD',
        phone: '84977700011',
        contactName: 'Snapshot Insert',
      });
    });
    const snapshotRequest = snapshotWorker;
    const snapshotInsert = insertedBooking;
    if (!snapshotRequest || !snapshotInsert) {
      throw new Error('staff calendar snapshot request was not started');
    }
    countGate.release();
    const snapshotPage = await snapshotRequest;
    assert.equal(countProbe.matched, 1);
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
  } finally {
    countGate.release();
    await Promise.allSettled([snapshotWorker]);
  }

  // --- 15. Staff cancellation: mandatory reason, freed interval, audit, idempotence ---
  const roomCancel = await createRoom(base, managerSession.cookie, { code: 'R215', ...ROOM_DEFAULTS });
  const roomRefuse = await createRoom(base, managerSession.cookie, { code: 'R216', ...ROOM_DEFAULTS });
  const roomGraceInside = await createRoom(base, managerSession.cookie, { code: 'R217', ...ROOM_DEFAULTS });
  const roomDue = await createRoom(base, managerSession.cookie, { code: 'R218', ...ROOM_DEFAULTS });
  const roomConfigured = await createRoom(base, managerSession.cookie, { code: 'R219', ...ROOM_DEFAULTS });

  const readBooking = (cookie: string, id: number) =>
    requestJson(base, 'GET', `/api/v1/bookings/${id}`, cookie);
  const cancelStaffBooking = (cookie: string, id: number, body: unknown) =>
    requestJson(base, 'POST', `/api/v1/bookings/${id}/cancel`, cookie, body);
  const markStaffNoShow = (cookie: string, id: number) =>
    requestJson(base, 'POST', `/api/v1/bookings/${id}/no-show`, cookie);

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

  const cancelAudits = await bookingAudits(db, 'BOOKING_CANCELLED', cancellable.body.id);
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
  assert.equal((await bookingAudits(db, 'BOOKING_CANCELLED', cancellable.body.id)).length, 1);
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
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', checkedInBooking.id)).length, 0);

  // --- 17. No-show is refused inside the configured hold grace ---
  const insideGraceHold = await seedCalendarBooking(db, {
    roomId: roomGraceInside.id,
    startsAt: new Date(Date.now() - 10 * 60_000),
    endsAt: new Date(Date.now() + 50 * 60_000),
    status: 'HELD',
    phone: '84900000060',
    contactName: 'Inside Grace Guest',
  });
  // The hold is inside its window on a free room, so check-in is offered as well.
  assert.deepEqual(
    (await readBooking(salesSession.cookie, insideGraceHold.id)).body.allowedActions,
    ['CHECK_IN', 'CANCEL'],
  );
  const earlyNoShow = await markStaffNoShow(salesSession.cookie, insideGraceHold.id);
  assert.equal(earlyNoShow.status, 409);
  assert.equal(earlyNoShow.body.error.code, 'BOOKING_NOT_CANCELLABLE');
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: insideGraceHold.id } })).status,
    'HELD',
  );
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', insideGraceHold.id)).length, 0);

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
  const releaseAudits = await bookingAudits(db, 'BOOKING_HOLD_RELEASED', dueHold.id);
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
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', dueHold.id)).length, 1);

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
    // With a 120-minute grace the start is back inside the check-in window, so CHECK_IN returns.
    assert.deepEqual(
      (await readBooking(salesSession.cookie, configuredHold.id)).body.allowedActions,
      ['CHECK_IN', 'CANCEL'],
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
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', configuredHold.id)).length, 1);

  // --- 20. The reusable batch release serves the ticket 08 sweep: one audit per release, no
  // second effect on a rerun, and no touch of a hold inside grace or a checked-in stay ---
  const roomBatch = await createRoom(base, managerSession.cookie, {
    code: 'R220',
    ...ROOM_DEFAULTS,
  });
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
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', firstDue.id)).length, 1);
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', secondDue.id)).length, 1);
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', batchInsideGrace.id)).length, 0);
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', batchCheckedIn.id)).length, 0);

  // A second sweep run applies nothing and adds no audit row.
  const secondSweep = await transaction((tx) =>
    releaseDueHeldBookings(tx, { bookingIds: batchIds }),
  );
  assert.deepEqual(
    secondSweep.map(({ applied }) => applied),
    [false, false, false, false],
  );
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', firstDue.id)).length, 1);
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', secondDue.id)).length, 1);

  // --- 21. An early check-out ends the stay for the same-guest rule too ---
  // A CHECKED_IN booking whose linked rental has checked out no longer occupies its room, so it
  // must not block a later booking by the same guest either. A stay that is still open does.
  const roomStillStaying = await createRoom(base, managerSession.cookie, {
    code: 'R221',
    ...ROOM_DEFAULTS,
  });
  const roomCheckedOut = await createRoom(base, managerSession.cookie, {
    code: 'R222',
    ...ROOM_DEFAULTS,
  });
  const roomAfterCheckout = await createRoom(base, managerSession.cookie, {
    code: 'R223',
    ...ROOM_DEFAULTS,
  });
  const stillStaying = await seedCalendarBooking(db, {
    roomId: roomStillStaying.id,
    startsAt: vietnamInstant(tomorrow, '08:00'),
    endsAt: vietnamInstant(tomorrow, '10:00'),
    status: 'CHECKED_IN',
    phone: '84900000080',
    contactName: 'Still Staying Guest',
  });
  const checkedOutStay = await seedCalendarBooking(db, {
    roomId: roomCheckedOut.id,
    startsAt: vietnamInstant(tomorrow, '08:00'),
    endsAt: vietnamInstant(tomorrow, '10:00'),
    status: 'CHECKED_IN',
    phone: '84900000081',
    contactName: 'Early Checkout Guest',
  });
  await db.roomRental.create({
    data: {
      roomId: roomStillStaying.id,
      roomBookingId: stillStaying.id,
      contactName: 'Still Staying Guest',
      phone: '84900000080',
      guestCount: 2,
      checkedInAt: vietnamInstant(tomorrow, '08:00'),
      expectedCheckoutAt: vietnamInstant(tomorrow, '10:00'),
      hourlyRate: 60_000,
      minimumDurationMinutes: 30,
      roundingMinutes: 15,
    },
  });
  await db.roomRental.create({
    data: {
      roomId: roomCheckedOut.id,
      roomBookingId: checkedOutStay.id,
      contactName: 'Early Checkout Guest',
      phone: '84900000081',
      guestCount: 2,
      checkedInAt: vietnamInstant(tomorrow, '08:00'),
      expectedCheckoutAt: vietnamInstant(tomorrow, '10:00'),
      checkedOutAt: vietnamInstant(tomorrow, '08:30'),
      hourlyRate: 60_000,
      minimumDurationMinutes: 30,
      roundingMinutes: 15,
    },
  });

  // The guest is still inside the room, so the same-guest rule refuses the second booking.
  const guestStillInTheRoom = await book(
    salesSession.cookie,
    bookingBody(roomAfterCheckout.id, { startTime: '09:00', endTime: '10:00' }, { phone: '0900000080' }),
  );
  assert.equal(guestStillInTheRoom.status, 409);
  assert.equal(guestStillInTheRoom.body.error.code, 'CUSTOMER_BOOKING_CONFLICT');

  // The guest checked out early, so the checked-in stay no longer blocks the identity.
  const afterEarlyCheckout = await book(
    salesSession.cookie,
    bookingBody(roomAfterCheckout.id, { startTime: '09:00', endTime: '10:00' }, { phone: '0900000081' }),
  );
  assert.equal(afterEarlyCheckout.status, 201, JSON.stringify(afterEarlyCheckout.body));
  assert.equal(afterEarlyCheckout.body.phone, '84900000081');

  // --- 22. Replacement booking finalizes overlapping expired holds without affecting unreplaced ones ---
  const roomReplace = await createRoom(base, managerSession.cookie, {
    code: 'R224',
    ...ROOM_DEFAULTS,
  });
  const roomUnreplaced = await createRoom(base, managerSession.cookie, {
    code: 'R225',
    ...ROOM_DEFAULTS,
  });
  const expiredAt = new Date(Date.now() - 60 * 60_000);
  const displacedHold = await seedCalendarBooking(db, {
    roomId: roomReplace.id,
    startsAt: expiredAt,
    endsAt: vietnamInstant(tomorrow, '11:00'),
    status: 'HELD',
    phone: '84900000090',
    contactName: 'Displaced Expired Hold',
  });
  const sameRoomNonOverlapping = await seedCalendarBooking(db, {
    roomId: roomReplace.id,
    startsAt: expiredAt,
    endsAt: vietnamInstant(tomorrow, '08:00'),
    status: 'HELD',
    phone: '84900000091',
    contactName: 'Same Room Adjacent Expired Hold',
  });
  const activeRoomUnreplaced = await seedCalendarBooking(db, {
    roomId: roomUnreplaced.id,
    startsAt: expiredAt,
    endsAt: vietnamInstant(tomorrow, '10:00'),
    status: 'HELD',
    phone: '84900000092',
    contactName: 'Active Room Unreplaced Expired Hold',
  });

  const displacedInAnotherRoom = await seedCalendarBooking(db, {
    roomId: roomUnreplaced.id,
    startsAt: expiredAt,
    endsAt: vietnamInstant(tomorrow, '11:00'),
    status: 'HELD',
    phone: '84900000093',
    contactName: 'Displaced Customer Hold',
  });

  let graceUpdated = false;
  const replacement = await withArmedTransactions(
    (tx) => new Proxy(tx, {
      get(target, property, receiver) {
        if (property !== 'roomBooking') return Reflect.get(target, property, receiver);
        return new Proxy(target.roomBooking, {
          get(bookings, operation, modelReceiver) {
            if (operation !== 'findMany') return Reflect.get(bookings, operation, modelReceiver);
            return async (query: Prisma.RoomBookingFindManyArgs) => {
              const result = await bookings.findMany(query);
              if (!graceUpdated && query.where?.OR?.some(({ status }) => status === 'CHECKED_IN')) {
                await db.systemSetting.upsert({
                  where: { key: BOOKING_HOLD_GRACE_SETTING_KEY },
                  create: { key: BOOKING_HOLD_GRACE_SETTING_KEY, value: '120' },
                  update: { value: '120' },
                });
                graceUpdated = true;
              }
              return result;
            };
          },
        });
      },
    }),
    () => book(
      salesSession.cookie,
      bookingBody(roomReplace.id, { startTime: '10:00', endTime: '11:00' }, { phone: '0900000093' }),
    ),
  );
  assert.ok(graceUpdated, 'the grace changes after the room conflict read');
  assert.equal(replacement.status, 201, JSON.stringify(replacement.body));

  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: displacedHold.id } })).status,
    'NO_SHOW',
  );
  const displacedAudits = await bookingAudits(db, 'BOOKING_HOLD_RELEASED', displacedHold.id);
  assert.equal(displacedAudits.length, 1);
  assert.equal(displacedAudits[0].employeeId, sales.id);
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: displacedInAnotherRoom.id } })).status,
    'NO_SHOW',
  );
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', displacedInAnotherRoom.id)).length, 1);

  // Non-overlapping expired holds on the same room or another active room stay HELD until swept.
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: sameRoomNonOverlapping.id } })).status,
    'HELD',
  );
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', sameRoomNonOverlapping.id)).length, 0);
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: activeRoomUnreplaced.id } })).status,
    'HELD',
  );
  assert.equal((await bookingAudits(db, 'BOOKING_HOLD_RELEASED', activeRoomUnreplaced.id)).length, 0);

  // A grace increase still applies to holds the new booking did not displace.
  try {
    assert.equal(
      (await db.roomBooking.findUniqueOrThrow({ where: { id: displacedHold.id } })).status,
      'NO_SHOW',
    );
    assert.equal(
      await transaction((tx) =>
        hasRoomIntervalConflict(
          tx,
          roomReplace.id,
          { start: vietnamInstant(tomorrow, '08:30'), end: vietnamInstant(tomorrow, '09:30') },
          new Date(),
        ),
      ),
      false,
      'a displaced hold stays finalized even when hold_grace_minutes increases',
    );
    assert.equal(
      await transaction((tx) =>
        hasRoomIntervalConflict(
          tx,
          roomUnreplaced.id,
          { start: vietnamInstant(tomorrow, '09:00'), end: vietnamInstant(tomorrow, '10:00') },
          new Date(),
        ),
      ),
      true,
      'an unreplaced hold on an active room still honors a live grace increase',
    );
  } finally {
    await db.systemSetting.delete({ where: { key: BOOKING_HOLD_GRACE_SETTING_KEY } });
  }

  // --- 23. A timed-out booking transaction releases the InnoDB creation row ---
  const timedOutPhone = '0999000010';
  const timedOutHeld = gatedSignal();
  const timeoutAbort = new AbortController();
  let timedOutTx: Promise<unknown> | undefined;
  try {
    timedOutTx = db.$transaction(
      async (tx) => {
        await lockRoomBookingCreation(tx);
        timedOutHeld.signal();
        await delay(1_000, undefined, { signal: timeoutAbort.signal }).catch(() => undefined);
      },
      { timeout: 250 },
    );
    await waitForLockPoint(timedOutHeld.reached, timedOutTx, 'timed-out creation lock holder');
    await assert.rejects(timedOutTx, { code: 'P2028' });
  } finally {
    timeoutAbort.abort();
    await Promise.allSettled([timedOutTx]);
  }
  const poolSessions = await Promise.all(
    Array.from({ length: 10 }, () =>
      db.$queryRaw`SELECT CONNECTION_ID() AS id, @@session.time_zone AS timeZone`,
    ),
  );
  for (const sessionRows of poolSessions) {
    const session = (sessionRows as { id?: unknown; timeZone?: string }[])[0];
    assert.equal(session?.timeZone, '+00:00');
  }
  const afterTimeoutStartedAt = Date.now();
  const afterTimeout = await book(
    salesSession.cookie,
    bookingBody(roomCrossB.id, { startTime: '22:30', endTime: '23:00' }, { phone: timedOutPhone }),
  );
  assert.equal(afterTimeout.status, 201, JSON.stringify(afterTimeout.body));
  assert.ok(
    Date.now() - afterTimeoutStartedAt < 2_000,
    'a booking after a timed-out creation transaction must succeed without waiting',
  );
});
