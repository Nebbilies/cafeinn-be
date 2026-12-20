import assert from 'node:assert/strict';
import test from 'node:test';
import { once } from 'node:events';
import { type AddressInfo, createServer } from 'node:net';
import { createApp } from '../src/app.ts';
import { ApiError } from '../src/common/api-error.ts';
import {
  MILLISECONDS_PER_DAY,
  MILLISECONDS_PER_MINUTE,
} from '../src/common/constants/time.constants.ts';
import { vietnamDate } from '../src/common/utils/time-interval.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import { type Transaction, transaction } from '../src/database/transaction.ts';
import { hashPassword } from '../src/modules/auth/auth-password.ts';
import {
  cancelHeldBookingForMaintenance,
  listUnexpiredHeldBookings,
  lockBookings,
  transferHeldBookingForMaintenance,
} from '../src/modules/bookings/bookings.public.ts';
import {
  assertRoomCapacity,
  assertRoomServiceable,
  findRoomAvailability,
  hasRoomIntervalConflict,
  lockRoomContext,
  lockRooms,
  readEffectiveRoomPricing,
} from '../src/modules/rooms/rooms.public.ts';
import { serve } from './support/http-fixture.ts';
import {
  isRowLockOn,
  login,
  requestJson,
  waitForLockPoint,
  withArmedTransactions,
} from './support/db-integration.ts';
import { roomsTestDatabaseUrl } from './support/rooms-test-database.ts';

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const target = roomsTestDatabaseUrl(process.env.ROOMS_TEST_DATABASE_URL);
process.env.DATABASE_URL = target;

function busyCells(
  rooms: readonly {
    busyIntervals: readonly { kind: string; startsAt: Date; endsAt: Date }[];
  }[],
) {
  return rooms.flatMap((room) =>
    room.busyIntervals.map((busy) => [
      busy.kind,
      busy.startsAt.toISOString(),
      busy.endsAt.toISOString(),
    ]),
  );
}

/**
 * Runs `run` while an ephemeral loopback TCP endpoint drops every accepted connection,
 * so post-commit maintenance notifications fail without a real SMTP server.
 */
async function withDroppingSmtp<T>(
  run: () => Promise<T>,
): Promise<{ result: T; connections: number }> {
  let connections = 0;
  const server = createServer((socket) => {
    connections += 1;
    socket.destroy();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const previousHost = process.env.SMTP_HOST;
  const previousPort = process.env.SMTP_PORT;
  process.env.SMTP_HOST = '127.0.0.1';
  process.env.SMTP_PORT = String((server.address() as AddressInfo).port);
  try {
    const result = await run();
    return { result, connections };
  } finally {
    if (previousHost === undefined) delete process.env.SMTP_HOST;
    else process.env.SMTP_HOST = previousHost;
    if (previousPort === undefined) delete process.env.SMTP_PORT;
    else process.env.SMTP_PORT = previousPort;
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
    });
  }
}

/**
 * Checks the envelope fields both availability calendars publish: the opening hours, the slot
 * width, and a booking horizon consistent with the request's start and end instants.
 */
function expectAvailabilityDayEnvelope(
  body: {
    opensAt: string;
    closesAt: string;
    slotMinutes: number;
    bookingWindow: { firstDate: string; lastDate: string };
  },
  requestStartedAt: number,
  requestFinishedAt: number,
) {
  assert.equal(body.opensAt, '07:00');
  assert.equal(body.closesAt, '23:00');
  assert.equal(body.slotMinutes, 30);
  const horizonAt = (at: number) => ({
    firstDate: vietnamDate(new Date(at)),
    lastDate: vietnamDate(new Date(at + 6 * MILLISECONDS_PER_DAY)),
  });
  const allowed = [horizonAt(requestStartedAt), horizonAt(requestFinishedAt)];
  assert.ok(
    allowed.some(
      (window) =>
        window.firstDate === body.bookingWindow.firstDate &&
        window.lastDate === body.bookingWindow.lastDate,
    ),
    `unexpected booking window ${JSON.stringify(body.bookingWindow)}`,
  );
}

/**
 * Copies an availability envelope without its horizon. Two requests that straddle Vietnam
 * midnight can resolve the horizon on different days, so parity checks compare the rest.
 */
function withoutBookingWindow(body: Record<string, unknown>) {
  const rest = { ...body };
  delete rest.bookingWindow;
  return rest;
}

test('study-room directory, pricing seam, booking maintenance seam, and maintenance lifecycle on isolated MySQL', async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);

  assert.equal(
    await db.employee.count(),
    0,
    'Integration target must be freshly migrated and empty',
  );
  assert.equal(await db.studyRoom.count(), 0);

  const roomsManage = await db.permission.create({
    data: { code: 'rooms.manage' },
  });
  const adminRole = await db.role.create({
    data: {
      name: 'ADMIN',
      rolePermissions: { create: { permissionId: roomsManage.id } },
    },
  });
  const staffRole = await db.role.create({ data: { name: 'SALES_STAFF' } });
  const password = 'test-Rooms-123';
  const passwordHash = await hashPassword(password);

  const admin = await db.employee.create({
    data: {
      username: 'rooms-admin',
      fullName: 'Rooms Admin',
      email: 'rooms-admin@example.test',
      passwordHash,
      status: 'ACTIVE',
      employeeRoles: { create: { roleId: adminRole.id } },
    },
  });
  await db.employee.create({
    data: {
      username: 'rooms-staff',
      fullName: 'Rooms Staff',
      email: 'rooms-staff@example.test',
      passwordHash,
      status: 'ACTIVE',
      employeeRoles: { create: { roleId: staffRole.id } },
    },
  });
  // Second manager session: authorization locks the caller's own employee row, so one shared
  // session would block the second worker before it reaches the study_rooms row lock.
  const secondManager = await db.employee.create({
    data: {
      username: 'rooms-admin-two',
      fullName: 'Rooms Admin Two',
      email: 'rooms-admin-two@example.test',
      passwordHash,
      status: 'ACTIVE',
      employeeRoles: { create: { roleId: adminRole.id } },
    },
  });

  const base = await serve(createApp(), context);
  const adminSession = await login(base, 'rooms-admin', password);
  const staffSession = await login(base, 'rooms-staff', password);
  const secondManagerSession = await login(base, 'rooms-admin-two', password);

  // --- 1. Directory create, duplicate race, search, list, detail, permissions ---
  const staffCreate = await requestJson(
    base,
    'POST',
    '/api/v1/rooms',
    staffSession.cookie,
    {
      code: 'r101',
      name: 'Quiet Pod',
      capacity: 4,
      hourlyRate: 60_000,
      minimumDurationMinutes: 60,
    },
  );
  assert.equal(staffCreate.status, 403);

  // Barrier after both code-availability pre-checks return null so both workers proceed
  // into INSERT concurrently and exercise the P2002 -> 409 ROOM_CODE_EXISTS mapping.
  let signalFirstChecked!: () => void;
  const firstChecked = new Promise<void>((resolve) => {
    signalFirstChecked = resolve;
  });
  let signalSecondChecked!: () => void;
  const secondChecked = new Promise<void>((resolve) => {
    signalSecondChecked = resolve;
  });
  let releaseCodeCheckGate!: () => void;
  const codeCheckGate = new Promise<void>((resolve) => {
    releaseCodeCheckGate = resolve;
  });
  let codeChecks = 0;

  function armDuplicateCodeBarrier(tx: Transaction) {
    const studyRoomProxy = new Proxy(tx.studyRoom, {
      get(target, prop, receiver) {
        if (prop !== 'findUnique') return Reflect.get(target, prop, receiver);
        return async (args: { where?: { code?: string } }) => {
          const row = await (
            target.findUnique as (input: unknown) => Promise<unknown>
          )(args);
          if (args?.where?.code === 'R101') {
            codeChecks += 1;
            if (codeChecks === 1) signalFirstChecked();
            else if (codeChecks === 2) signalSecondChecked();
            await codeCheckGate;
          }
          return row;
        };
      },
    });
    return new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop === 'studyRoom') return studyRoomProxy;
        return Reflect.get(target, prop, receiver);
      },
    });
  }

  let race1Promise: ReturnType<typeof requestJson> | undefined;
  let race2Promise: ReturnType<typeof requestJson> | undefined;
  let race1!: Awaited<ReturnType<typeof requestJson>>;
  let race2!: Awaited<ReturnType<typeof requestJson>>;
  try {
    await withArmedTransactions(armDuplicateCodeBarrier, async () => {
      race1Promise = requestJson(base, 'POST', '/api/v1/rooms', adminSession.cookie, {
        code: ' r101 ',
        name: 'Alpha Study',
        capacity: 4,
        hourlyRate: 60_000,
        minimumDurationMinutes: 60,
      });
      race2Promise = requestJson(
        base,
        'POST',
        '/api/v1/rooms',
        secondManagerSession.cookie,
        {
          code: 'R101',
          name: 'Alpha Race',
          capacity: 4,
          hourlyRate: 60_000,
          minimumDurationMinutes: 60,
        },
      );
      await waitForLockPoint(firstChecked, race1Promise, 'first create-room pre-check');
      await waitForLockPoint(secondChecked, race2Promise, 'second create-room pre-check');
    });
    if (!race1Promise || !race2Promise) {
      throw new Error('duplicate-code workers were not started');
    }
    releaseCodeCheckGate();
    [race1, race2] = await Promise.all([race1Promise, race2Promise]);
  } finally {
    releaseCodeCheckGate();
    await Promise.allSettled([race1Promise, race2Promise]);
  }
  assert.equal(codeChecks, 2);
  const raceStatuses = [race1.status, race2.status].sort((a, b) => a - b);
  assert.deepEqual(raceStatuses, [201, 409]);
  const roomA = race1.status === 201 ? race1.body : race2.body;
  const roomACreatorId = race1.status === 201 ? admin.id : secondManager.id;
  const raceConflict = race1.status === 409 ? race1.body : race2.body;
  assert.equal(roomA.code, 'R101');
  assert.equal(roomA.status, 'ACTIVE');
  assert.equal('deletedAt' in roomA, false);
  assert.equal(raceConflict.error.code, 'ROOM_CODE_EXISTS');

  const createB = await requestJson(
    base,
    'POST',
    '/api/v1/rooms',
    adminSession.cookie,
    {
      code: 'R102',
      name: 'Beta Large',
      capacity: 8,
      hourlyRate: 120_000,
      minimumDurationMinutes: 30,
      amenities: '  Projector, Whiteboard  ',
    },
  );
  assert.equal(createB.status, 201);
  const roomB = createB.body;
  assert.equal(roomB.amenities, 'Projector, Whiteboard');

  const createC = await requestJson(
    base,
    'POST',
    '/api/v1/rooms',
    adminSession.cookie,
    {
      code: 'R103',
      name: 'Gamma Maint',
      capacity: 6,
      hourlyRate: 90_000,
      minimumDurationMinutes: 30,
      status: 'MAINTENANCE',
    },
  );
  assert.equal(createC.status, 201);
  const roomC = createC.body;

  const createSmall = await requestJson(
    base,
    'POST',
    '/api/v1/rooms',
    adminSession.cookie,
    {
      code: 'R104',
      name: 'Small Booth',
      capacity: 2,
      hourlyRate: 40_000,
      minimumDurationMinutes: 30,
    },
  );
  assert.equal(createSmall.status, 201);
  const roomSmall = createSmall.body;

  // Search by code and name, filter by status, sort with tie-breaker, page past end
  const searchByName = await requestJson(
    base,
    'GET',
    '/api/v1/rooms?search=Beta',
    staffSession.cookie,
  );
  assert.equal(searchByName.status, 200);
  assert.deepEqual(
    searchByName.body.items.map((item: { code: string }) => item.code),
    ['R102'],
  );

  const listActive = await requestJson(
    base,
    'GET',
    '/api/v1/rooms?status=ACTIVE&sort=hourlyRate.desc',
    staffSession.cookie,
  );
  assert.equal(listActive.status, 200);
  assert.deepEqual(
    listActive.body.items.map((item: { code: string }) => item.code),
    ['R102', 'R101', 'R104'],
  );
  assert.equal(
    listActive.body.items.find((item: { code: string }) => item.code === 'R102')
      .amenities,
    'Projector, Whiteboard',
  );

  const pastPage = await requestJson(
    base,
    'GET',
    '/api/v1/rooms?page=5&pageSize=10',
    staffSession.cookie,
  );
  assert.equal(pastPage.status, 200);
  assert.deepEqual(pastPage.body.items, []);
  assert.equal(pastPage.body.pagination.totalItems, 4);

  const detailRes = await requestJson(
    base,
    'GET',
    `/api/v1/rooms/${roomA.id}`,
    staffSession.cookie,
  );
  assert.equal(detailRes.status, 200);
  assert.equal(detailRes.body.code, 'R101');
  assert.equal(detailRes.body.amenities, null);
  const detailB = await requestJson(
    base,
    'GET',
    `/api/v1/rooms/${roomB.id}`,
    staffSession.cookie,
  );
  assert.equal(detailB.body.amenities, 'Projector, Whiteboard');

  // --- 2. Rooms public seam & effective pricing policy + snapshot isolation ---
  const shift = await db.cashierShift.create({
    data: { employeeId: admin.id, openedAt: new Date(), openingCashAdjustment: 0 },
  });

  await transaction(async (tx) => {
    await lockRooms(tx, [roomB.id, roomA.id, roomB.id]);
    const ctxA = await lockRoomContext(tx, roomA.id);
    assertRoomServiceable(ctxA);
    assertRoomCapacity(ctxA, 4);
    assert.throws(
      () => assertRoomCapacity(ctxA, 5),
      (err) => err instanceof ApiError && err.code === 'ROOM_CAPACITY_EXCEEDED',
    );

    const ctxC = await lockRoomContext(tx, roomC.id);
    assert.throws(
      () => assertRoomServiceable(ctxC),
      (err) => err instanceof ApiError && err.code === 'ROOM_UNAVAILABLE',
    );

    await assert.rejects(
      () => lockRoomContext(tx, 999_999),
      (err) => err instanceof ApiError && err.code === 'ROOM_NOT_FOUND',
    );
    await assert.rejects(
      () => readEffectiveRoomPricing(tx, 999_999),
      (err) => err instanceof ApiError && err.code === 'ROOM_NOT_FOUND',
    );

    const defaultPricing = await readEffectiveRoomPricing(tx, roomA.id);
    assert.deepEqual(defaultPricing, {
      hourlyRate: 60_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
    });
  });

  await db.systemSetting.create({
    data: { key: 'rooms.rounding_minutes', value: '30' },
  });
  await transaction(async (tx) => {
    assert.equal(
      (await readEffectiveRoomPricing(tx, roomA.id)).roundingMinutes,
      30,
    );
  });

  await db.systemSetting.create({
    data: { key: `rooms.${roomA.id}.rounding_minutes`, value: '10' },
  });
  const snapPricing = await transaction((tx) =>
    readEffectiveRoomPricing(tx, roomA.id),
  );
  assert.equal(snapPricing.roundingMinutes, 10);

  // Copy snapshot into a historical rental, then reprice roomA; rental snapshot stays unchanged
  const paidOrder = await db.order.create({
    data: {
      createdInShiftId: shift.id,
      serviceType: 'TAKEAWAY',
      status: 'PAID',
      totalAmount: 60_000,
    },
  });
  const histRental = await db.roomRental.create({
    data: {
      roomId: roomA.id,
      roomChargeOrderId: paidOrder.id,
      contactName: 'Historic Guest',
      phone: '0900000001',
      guestCount: 2,
      checkedInAt: new Date('2026-12-01T08:00:00.000Z'),
      checkedOutAt: new Date('2026-12-01T09:00:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-01T09:00:00.000Z'),
      hourlyRate: snapPricing.hourlyRate,
      minimumDurationMinutes: snapPricing.minimumDurationMinutes,
      roundingMinutes: snapPricing.roundingMinutes,
      amount: 60_000,
    },
  });

  const patchA = await requestJson(
    base,
    'PATCH',
    `/api/v1/rooms/${roomA.id}`,
    adminSession.cookie,
    { hourlyRate: 75_000, name: 'Alpha Repriced', amenities: 'WiFi' },
  );
  assert.equal(patchA.status, 200);
  assert.equal(patchA.body.hourlyRate, 75_000);
  assert.equal(patchA.body.amenities, 'WiFi');

  // An empty value and an explicit null both clear the stored amenities.
  const patchEmpty = await requestJson(
    base,
    'PATCH',
    `/api/v1/rooms/${roomA.id}`,
    adminSession.cookie,
    { amenities: '  ' },
  );
  assert.equal(patchEmpty.status, 200);
  assert.equal(patchEmpty.body.amenities, null);
  const patchRepopulate = await requestJson(
    base,
    'PATCH',
    `/api/v1/rooms/${roomA.id}`,
    adminSession.cookie,
    { amenities: 'WiFi' },
  );
  assert.equal(patchRepopulate.status, 200);
  assert.equal(patchRepopulate.body.amenities, 'WiFi');
  const patchNull = await requestJson(
    base,
    'PATCH',
    `/api/v1/rooms/${roomA.id}`,
    adminSession.cookie,
    { amenities: null },
  );
  assert.equal(patchNull.status, 200);
  assert.equal(patchNull.body.amenities, null);

  // The repriced room hands its new rate to the next rental while the historical rental keeps its snapshot
  const repricedPricing = await transaction((tx) =>
    readEffectiveRoomPricing(tx, roomA.id),
  );
  assert.equal(repricedPricing.hourlyRate, 75_000);

  const histAfter = await db.roomRental.findUniqueOrThrow({
    where: { id: histRental.id },
  });
  assert.equal(histAfter.hourlyRate, 60_000);
  assert.equal(histAfter.roundingMinutes, 10);

  await db.systemSetting.update({
    where: { key: `rooms.${roomA.id}.rounding_minutes` },
    data: { value: 'invalid' },
  });
  await assert.rejects(
    () => transaction((tx) => readEffectiveRoomPricing(tx, roomA.id)),
    (err) =>
      err instanceof ApiError &&
      err.status === 500 &&
      err.code === 'ROOM_POLICY_INVALID',
  );
  await db.systemSetting.delete({
    where: { key: `rooms.${roomA.id}.rounding_minutes` },
  });

  // --- 3. Immediate maintenance impact (unexpired bookings, active rentals, contact details) ---
  const futureDay = new Date(Date.now() + 14 * 24 * 60 * 60 * 1000)
    .toISOString()
    .slice(0, 10);
  const atFutureUtc = (time: string, daysLater = 0) =>
    new Date(Date.parse(`${futureDay}T${time}.000Z`) + daysLater * 86_400_000);
  const winStart = atFutureUtc('10:00:00');
  const winEnd = atFutureUtc('14:00:00');

  const bookingBoundaryStart = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Boundary Start',
      phone: '0900000010',
      email: 'alice@example.test',
      channel: 'ONLINE',
      guestCount: 3,
      expectedCheckinAt: atFutureUtc('08:00:00'),
      expectedCheckoutAt: winStart,
      status: 'HELD',
    },
  });
  const bookingMiddle = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Middle Guest',
      phone: '0900000011',
      channel: 'STAFF_ASSISTED',
      guestCount: 4,
      expectedCheckinAt: atFutureUtc('11:00:00'),
      expectedCheckoutAt: atFutureUtc('13:00:00'),
      status: 'HELD',
    },
  });
  const bookingBoundaryEnd = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Boundary End',
      phone: '0900000013',
      email: 'dave@example.test',
      channel: 'ONLINE',
      guestCount: 3,
      expectedCheckinAt: winEnd,
      expectedCheckoutAt: atFutureUtc('16:00:00'),
      status: 'HELD',
    },
  });
  await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Cancelled Ignored',
      phone: '0900000014',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: atFutureUtc('11:00:00'),
      expectedCheckoutAt: atFutureUtc('12:00:00'),
      status: 'CANCELLED',
    },
  });
  await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'NoShow Ignored',
      phone: '0900000015',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: atFutureUtc('11:00:00'),
      expectedCheckoutAt: atFutureUtc('12:00:00'),
      status: 'NO_SHOW',
    },
  });
  const farBooking = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Later Phone Guest',
      phone: '0900000012',
      channel: 'STAFF_ASSISTED',
      guestCount: 2,
      expectedCheckinAt: atFutureUtc('14:01:00', 7),
      expectedCheckoutAt: atFutureUtc('16:00:00', 7),
      status: 'HELD',
    },
  });
  const transferFarBooking = {
    bookingId: farBooking.id,
    action: 'TRANSFER',
    targetRoomId: roomB.id,
  } as const;
  const expiredMaintenanceHold = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Expired Hold',
      phone: '0900000016',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: new Date(Date.now() - 2 * 86_400_000),
      expectedCheckoutAt: new Date(Date.now() - 86_400_000),
      status: 'HELD',
    },
  });
  const ongoingExpiredMaintenanceHold = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Ongoing Expired Hold',
      phone: '0900000017',
      channel: 'STAFF_ASSISTED',
      guestCount: 2,
      expectedCheckinAt: new Date(Date.now() - 60 * MILLISECONDS_PER_MINUTE),
      expectedCheckoutAt: atFutureUtc('18:00:00'),
      status: 'HELD',
    },
  });

  await transaction(async (tx) => {
    const unexpired = await listUnexpiredHeldBookings(tx, roomA.id, new Date());
    assert.deepEqual(
      unexpired.map((booking) => booking.id),
      [bookingBoundaryStart.id, bookingMiddle.id, bookingBoundaryEnd.id, farBooking.id],
    );
    await lockBookings(tx, [
      bookingBoundaryEnd.id,
      bookingMiddle.id,
      bookingBoundaryStart.id,
    ]);
  });

  // Preview on unaffected room returns empty arrays
  const emptyImpact = await requestJson(
    base,
    'GET',
    `/api/v1/rooms/${roomSmall.id}/maintenance-impact`,
    adminSession.cookie,
  );
  assert.equal(emptyImpact.status, 200);
  assert.deepEqual(emptyImpact.body.bookings, []);
  assert.deepEqual(emptyImpact.body.rentals, []);

  // Preview requires rooms.manage
  const impactForbidden = await requestJson(
    base,
    'GET',
    `/api/v1/rooms/${roomA.id}/maintenance-impact`,
    staffSession.cookie,
  );
  assert.equal(impactForbidden.status, 403);

  const enterForbidden = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    staffSession.cookie,
    { resolutions: [] },
  );
  assert.equal(enterForbidden.status, 403);

  // Add one active walk-in rental and one active booking-linked rental to test preview effective contact & ordering
  const linkedBooking = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Linked Rental Guest',
      phone: '0900000098',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: atFutureUtc('09:00:00'),
      expectedCheckoutAt: atFutureUtc('11:00:00'),
      status: 'CHECKED_IN',
    },
  });
  const activeLinkedRental = await db.roomRental.create({
    data: {
      roomId: roomA.id,
      roomBookingId: linkedBooking.id,
      guestCount: 2,
      checkedInAt: atFutureUtc('09:00:00'),
      expectedCheckoutAt: atFutureUtc('11:00:00'),
      hourlyRate: 75_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
    },
  });
  const activeWalkinRental = await db.roomRental.create({
    data: {
      roomId: roomA.id,
      contactName: 'Active Walkin',
      phone: '0900000099',
      guestCount: 2,
      checkedInAt: atFutureUtc('09:30:00'),
      expectedCheckoutAt: atFutureUtc('11:30:00'),
      hourlyRate: 75_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
    },
  });

  const impactRes = await requestJson(
    base,
    'GET',
    `/api/v1/rooms/${roomA.id}/maintenance-impact`,
    adminSession.cookie,
  );
  assert.equal(impactRes.status, 200);
  assert.deepEqual(
    impactRes.body.bookings.map((booking: { id: number; manualContactPhone: string | null }) =>
      [booking.id, booking.manualContactPhone]),
    [
      [bookingBoundaryStart.id, null],
      [bookingMiddle.id, '0900000011'],
      [bookingBoundaryEnd.id, null],
      [farBooking.id, '0900000012'],
    ],
  );
  assert.equal('email' in impactRes.body.bookings[0], false);
  assert.deepEqual(
    impactRes.body.rentals.map((r: { contactName: string }) => r.contactName),
    ['Linked Rental Guest', 'Active Walkin'],
  );

  // Active rental blocks enter-maintenance with 409 ROOM_IN_USE
  const inUseEnter = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    { resolutions: [] },
  );
  assert.equal(inUseEnter.status, 409);
  assert.equal(inUseEnter.body.error.code, 'ROOM_IN_USE');
  assert.equal(
    (await db.studyRoom.findUniqueOrThrow({ where: { id: roomA.id } })).status,
    'ACTIVE',
  );

  // Checkout both active rentals so roomA is no longer in use by rentals
  await db.roomRental.updateMany({
    where: { id: { in: [activeLinkedRental.id, activeWalkinRental.id] } },
    data: {
      checkedOutAt: atFutureUtc('09:45:00'),
      roomChargeOrderId: paidOrder.id,
      amount: 75_000,
    },
  });

  // Unclosed CHECKED_IN booking without a rental also returns 409 ROOM_IN_USE
  const unclosedCheckedIn = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Unclosed Checkin',
      phone: '0900000097',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: atFutureUtc('11:30:00'),
      expectedCheckoutAt: atFutureUtc('12:30:00'),
      status: 'CHECKED_IN',
    },
  });
  const unclosedInUse = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    { resolutions: [] },
  );
  assert.equal(unclosedInUse.status, 409);
  assert.equal(unclosedInUse.body.error.code, 'ROOM_IN_USE');
  await db.roomBooking.update({
    where: { id: unclosedCheckedIn.id },
    data: { status: 'CANCELLED' },
  });

  // --- 4. Enter maintenance validation, conflicts, rollback, and checked-out regression ---
  // Omitting a later booking leaves the plan incomplete.
  const staleEnter = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    {
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'CANCEL', reason: 'Maintenance' },
        { bookingId: bookingMiddle.id, action: 'CANCEL', reason: 'Maintenance' },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'Maintenance' },
      ],
    },
  );
  assert.equal(staleEnter.status, 409);
  assert.equal(staleEnter.body.error.code, 'ROOM_MAINTENANCE_PLAN_CHANGED');
  assert.equal(
    (await db.studyRoom.findUniqueOrThrow({ where: { id: roomA.id } })).status,
    'ACTIVE',
  );

  // Target capacity exceeded -> 409 ROOM_CAPACITY_EXCEEDED and rolls back earlier resolution
  const capExceeded = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    {
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'CANCEL', reason: 'Rolled back' },
        { bookingId: bookingMiddle.id, action: 'TRANSFER', targetRoomId: roomSmall.id },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'Rolled back' },
        transferFarBooking,
      ],
    },
  );
  assert.equal(capExceeded.status, 409);
  assert.equal(capExceeded.body.error.code, 'ROOM_CAPACITY_EXCEEDED');
  // Verify rollback: bookingBoundaryStart is still HELD
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: bookingBoundaryStart.id } })).status,
    'HELD',
  );

  // Target in MAINTENANCE -> 422 ROOM_UNAVAILABLE
  const maintTarget = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    {
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'TRANSFER', targetRoomId: roomC.id },
        { bookingId: bookingMiddle.id, action: 'CANCEL', reason: 'AC servicing' },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'AC servicing' },
        transferFarBooking,
      ],
    },
  );
  assert.equal(maintTarget.status, 422);
  assert.equal(maintTarget.body.error.code, 'ROOM_UNAVAILABLE');

  // Existing HELD booking on roomB overlapping bookingMiddle (11:00-13:00) -> 409 BOOKING_SLOT_TAKEN
  const roomBOccupier = await db.roomBooking.create({
    data: {
      roomId: roomB.id,
      contactName: 'Existing RoomB Guest',
      phone: '0900000050',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: atFutureUtc('12:00:00'),
      expectedCheckoutAt: winEnd,
      status: 'HELD',
    },
  });
  const slotTaken = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    {
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'TRANSFER', targetRoomId: roomB.id },
        { bookingId: bookingMiddle.id, action: 'TRANSFER', targetRoomId: roomB.id },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'test' },
        transferFarBooking,
      ],
    },
  );
  assert.equal(slotTaken.status, 409);
  assert.equal(slotTaken.body.error.code, 'BOOKING_SLOT_TAKEN');
  await db.roomBooking.update({
    where: { id: roomBOccupier.id },
    data: { status: 'CANCELLED' },
  });

  // An open rental blocks the transfer even when its forecasted checkout has passed, because
  // the calendar clips an overrunning rental at the reference instant.
  const overrunRental = await db.roomRental.create({
    data: {
      roomId: roomB.id,
      contactName: 'Overrunning Guest',
      phone: '0900000052',
      guestCount: 2,
      checkedInAt: new Date(Date.now() - 2 * 60 * 60 * 1000),
      expectedCheckoutAt: new Date(Date.now() - 60 * 60 * 1000),
      hourlyRate: 75_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
    },
  });
  const overrunConflict = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    {
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'TRANSFER', targetRoomId: roomB.id },
        { bookingId: bookingMiddle.id, action: 'CANCEL', reason: 'test' },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'test' },
        transferFarBooking,
      ],
    },
  );
  assert.equal(overrunConflict.status, 409);
  assert.equal(overrunConflict.body.error.code, 'BOOKING_SLOT_TAKEN');
  await db.roomRental.update({
    where: { id: overrunRental.id },
    data: { checkedOutAt: new Date() },
  });

  // In-batch transfer conflict: two overlapping bookings transferred to roomB -> 409 BOOKING_SLOT_TAKEN
  const overlapHelper = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Overlap Batch Guest',
      phone: '0900000051',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: atFutureUtc('12:00:00'),
      expectedCheckoutAt: atFutureUtc('13:30:00'),
      status: 'HELD',
    },
  });
  const inBatchConflict = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    {
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'CANCEL', reason: 'test' },
        { bookingId: bookingMiddle.id, action: 'TRANSFER', targetRoomId: roomB.id },
        { bookingId: overlapHelper.id, action: 'TRANSFER', targetRoomId: roomB.id },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'test' },
        transferFarBooking,
      ],
    },
  );
  assert.equal(inBatchConflict.status, 409);
  assert.equal(inBatchConflict.body.error.code, 'BOOKING_SLOT_TAKEN');
  await db.roomBooking.update({
    where: { id: overlapHelper.id },
    data: { status: 'CANCELLED' },
  });

  // Regression check: target roomB has an adjacent HELD booking ending at 14:00 AND a CHECKED_IN booking
  // whose rental already checked out during 08:00-10:00; neither should block transfers to roomB!
  await db.roomBooking.create({
    data: {
      roomId: roomB.id,
      contactName: 'Adjacent Prior Guest',
      phone: '0900000052',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: atFutureUtc('12:00:00'),
      expectedCheckoutAt: winEnd,
      status: 'HELD',
    },
  });
  const checkedOutTargetBooking = await db.roomBooking.create({
    data: {
      roomId: roomB.id,
      contactName: 'Early Checkout Guest',
      phone: '0900000053',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: atFutureUtc('08:00:00'),
      expectedCheckoutAt: winStart,
      status: 'CHECKED_IN',
    },
  });
  await db.roomRental.create({
    data: {
      roomId: roomB.id,
      roomBookingId: checkedOutTargetBooking.id,
      guestCount: 2,
      checkedInAt: atFutureUtc('08:00:00'),
      checkedOutAt: atFutureUtc('08:30:00'),
      readyConfirmedAt: atFutureUtc('08:35:00'),
      expectedCheckoutAt: winStart,
      roomChargeOrderId: paidOrder.id,
      hourlyRate: 120_000,
      minimumDurationMinutes: 30,
      roundingMinutes: 15,
      amount: 60_000,
    },
  });

  const displacedTargetHold = await db.roomBooking.create({
    data: {
      roomId: roomB.id,
      contactName: 'Expired Target Hold',
      phone: '0900000054',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: new Date(Date.now() - 60 * MILLISECONDS_PER_MINUTE),
      expectedCheckoutAt: atFutureUtc('18:00:00'),
      status: 'HELD',
    },
  });

  // SMTP failure leaves the committed maintenance result and manual contacts available.
  const { result: enterWithFailingMail, connections: smtpConnections } =
    await withDroppingSmtp(() =>
      requestJson(
        base,
        'POST',
        `/api/v1/rooms/${roomA.id}/enter-maintenance`,
        adminSession.cookie,
        {
          resolutions: [
            { bookingId: bookingBoundaryStart.id, action: 'TRANSFER', targetRoomId: roomB.id },
            { bookingId: bookingMiddle.id, action: 'CANCEL', reason: 'AC servicing' },
            { bookingId: bookingBoundaryEnd.id, action: 'TRANSFER', targetRoomId: roomB.id },
            transferFarBooking,
          ],
        },
      ),
    );
  assert.equal(enterWithFailingMail.status, 200);
  const closedTargetHold = await db.roomBooking.findUniqueOrThrow({ where: { id: displacedTargetHold.id } });
  assert.equal(closedTargetHold.status, 'NO_SHOW');
  assert.deepEqual(enterWithFailingMail.body.manualContacts, [
    {
      bookingId: bookingMiddle.id,
      contactName: 'Middle Guest',
      phone: '0900000011',
      action: 'CANCEL',
    },
    {
      bookingId: farBooking.id,
      contactName: 'Later Phone Guest',
      phone: '0900000012',
      action: 'TRANSFER',
      targetRoomId: roomB.id,
    },
  ]);
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: farBooking.id } })).roomId,
    roomB.id,
  );
  assert.ok(smtpConnections >= 1, 'Expected post-commit notifier to attempt SMTP delivery');

  assert.equal(
    (await db.studyRoom.findUniqueOrThrow({ where: { id: roomA.id } })).status,
    'MAINTENANCE',
  );
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: bookingBoundaryStart.id } })).roomId,
    roomB.id,
  );
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: bookingBoundaryEnd.id } })).roomId,
    roomB.id,
  );
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: bookingMiddle.id } })).status,
    'CANCELLED',
  );
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: expiredMaintenanceHold.id } })).status,
    'NO_SHOW',
  );
  assert.equal(
    (await db.roomBooking.findUniqueOrThrow({ where: { id: ongoingExpiredMaintenanceHold.id } }))
      .status,
    'NO_SHOW',
  );

  // Second resolution on cancelled booking fails with 409 BOOKING_NOT_RESOLVABLE
  await assert.rejects(
    () =>
      transaction((tx) =>
        cancelHeldBookingForMaintenance(tx, {
          bookingId: bookingMiddle.id,
          reason: 'Repeat',
          actorId: admin.id,
        }),
      ),
    (err) => err instanceof ApiError && err.code === 'BOOKING_NOT_RESOLVABLE',
  );
  await assert.rejects(
    () =>
      transaction((tx) =>
        transferHeldBookingForMaintenance(tx, {
          bookingId: bookingMiddle.id,
          targetRoomId: roomB.id,
          actorId: admin.id,
        }),
      ),
    (err) => err instanceof ApiError && err.code === 'BOOKING_NOT_RESOLVABLE',
  );

  // Exit maintenance -> 204, re-exit -> 409 ROOM_NOT_IN_MAINTENANCE
  const exitRes = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/exit-maintenance`,
    adminSession.cookie,
  );
  assert.equal(exitRes.status, 204);
  const exitAgain = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/exit-maintenance`,
    adminSession.cookie,
  );
  assert.equal(exitAgain.status, 409);
  assert.equal(exitAgain.body.error.code, 'ROOM_NOT_IN_MAINTENANCE');

  // Increasing hold_grace_minutes after maintenance cannot reactivate finalized holds on roomA,
  // while an unreplaced expired hold on active roomB still honors the grace increase.
  const unreplacedRoomBHold = await db.roomBooking.create({
    data: {
      roomId: roomB.id,
      contactName: 'Unreplaced Active Hold',
      phone: '0900000018',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: new Date(Date.now() - 60 * MILLISECONDS_PER_MINUTE),
      expectedCheckoutAt: atFutureUtc('18:00:00'),
      status: 'HELD',
    },
  });
  await db.systemSetting.upsert({
    where: { key: 'bookings.hold_grace_minutes' },
    create: { key: 'bookings.hold_grace_minutes', value: '240' },
    update: { value: '240' },
  });
  try {
    const checkWindow = { start: atFutureUtc('16:30:00'), end: atFutureUtc('18:00:00') };
    assert.equal(
      (await db.roomBooking.findUniqueOrThrow({ where: { id: ongoingExpiredMaintenanceHold.id } }))
        .status,
      'NO_SHOW',
    );
    assert.equal(
      await transaction((tx) =>
        hasRoomIntervalConflict(tx, roomA.id, checkWindow, new Date()),
      ),
      false,
      'maintenance-finalized expired hold stays NO_SHOW after grace increase',
    );
    assert.equal(
      await transaction((tx) =>
        hasRoomIntervalConflict(tx, roomB.id, checkWindow, new Date()),
      ),
      true,
      'unreplaced expired hold on active room still honors live grace increase',
    );
  } finally {
    await db.systemSetting.delete({ where: { key: 'bookings.hold_grace_minutes' } });
    await db.roomBooking.delete({ where: { id: unreplacedRoomBHold.id } });
  }

  // Concurrent enter-maintenance contention on roomSmall, gated on the real study_rooms row lock:
  // the first request holds the lock, the second blocks on it, then observes the committed status.
  let signalFirstLocked!: () => void;
  const firstLocked = new Promise<void>((resolve) => {
    signalFirstLocked = resolve;
  });
  let signalSecondReachedLock!: () => void;
  const secondReachedLock = new Promise<void>((resolve) => {
    signalSecondReachedLock = resolve;
  });
  let releaseFirstLock!: () => void;
  const firstLockGate = new Promise<void>((resolve) => {
    releaseFirstLock = resolve;
  });
  let matchedLocks = 0;

  function armEnterMaintenanceLock(tx: Transaction) {
    return new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== '$queryRaw') return Reflect.get(target, prop, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (!isRowLockOn(strings, values, 'FROM study_rooms', roomSmall.id)) {
            return target.$queryRaw(strings, ...values);
          }
          matchedLocks += 1;
          if (matchedLocks > 1) {
            const query = target.$queryRaw(strings, ...values);
            signalSecondReachedLock();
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

  const enterSmallBody = {
    resolutions: [],
  };
  let firstEnterSmall: ReturnType<typeof requestJson> | undefined;
  let secondEnterSmall: ReturnType<typeof requestJson> | undefined;
  try {
    await withArmedTransactions(armEnterMaintenanceLock, async () => {
      firstEnterSmall = requestJson(
        base,
        'POST',
        `/api/v1/rooms/${roomSmall.id}/enter-maintenance`,
        adminSession.cookie,
        enterSmallBody,
      );
      await waitForLockPoint(firstLocked, firstEnterSmall, 'first enter-maintenance request');
      secondEnterSmall = requestJson(
        base,
        'POST',
        `/api/v1/rooms/${roomSmall.id}/enter-maintenance`,
        secondManagerSession.cookie,
        enterSmallBody,
      );
      await waitForLockPoint(
        secondReachedLock,
        secondEnterSmall,
        'second enter-maintenance request',
      );
    });
    if (!firstEnterSmall || !secondEnterSmall) {
      throw new Error('enter-maintenance workers were not started');
    }
    releaseFirstLock();
    const [maintRace1, maintRace2] = await Promise.all([
      firstEnterSmall,
      secondEnterSmall,
    ]);
    assert.deepEqual(
      [maintRace1.status, maintRace2.status].sort((a, b) => a - b),
      [200, 409],
    );
    const maintConflict = maintRace1.status === 409 ? maintRace1.body : maintRace2.body;
    assert.equal(maintConflict.error.code, 'ROOM_ALREADY_IN_MAINTENANCE');
    assert.equal(
      (await db.studyRoom.findUniqueOrThrow({ where: { id: roomSmall.id } })).status,
      'MAINTENANCE',
    );
  } finally {
    releaseFirstLock();
    await firstEnterSmall?.catch(() => {});
    await secondEnterSmall?.catch(() => {});
  }

  // --- 5. Soft delete guards and rental history ---
  // roomB has upcoming HELD bookings -> 409 ROOM_HAS_FUTURE_BOOKING
  const delFuture = await requestJson(
    base,
    'DELETE',
    `/api/v1/rooms/${roomB.id}`,
    adminSession.cookie,
  );
  assert.equal(delFuture.status, 409);
  assert.equal(delFuture.body.error.code, 'ROOM_HAS_FUTURE_BOOKING');

  // roomC with active rental -> 409 ROOM_IN_USE
  const openOrder = await db.order.create({
    data: {
      createdInShiftId: shift.id,
      serviceType: 'TAKEAWAY',
      status: 'OPEN',
      totalAmount: 90_000,
    },
  });
  const roomCRental = await db.roomRental.create({
    data: {
      roomId: roomC.id,
      contactName: 'Delete Guard Guest',
      phone: '0900000077',
      guestCount: 2,
      checkedInAt: new Date('2026-12-01T08:00:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-01T09:00:00.000Z'),
      hourlyRate: 90_000,
      minimumDurationMinutes: 30,
      roundingMinutes: 15,
    },
  });
  const delInUse = await requestJson(
    base,
    'DELETE',
    `/api/v1/rooms/${roomC.id}`,
    adminSession.cookie,
  );
  assert.equal(delInUse.status, 409);
  assert.equal(delInUse.body.error.code, 'ROOM_IN_USE');

  // Checked out with OPEN order -> 409 ROOM_HAS_OUTSTANDING_CHARGE
  await db.roomRental.update({
    where: { id: roomCRental.id },
    data: {
      checkedOutAt: new Date('2026-12-01T09:00:00.000Z'),
      roomChargeOrderId: openOrder.id,
      amount: 90_000,
    },
  });
  const delOpenCharge = await requestJson(
    base,
    'DELETE',
    `/api/v1/rooms/${roomC.id}`,
    adminSession.cookie,
  );
  assert.equal(delOpenCharge.status, 409);
  assert.equal(delOpenCharge.body.error.code, 'ROOM_HAS_OUTSTANDING_CHARGE');

  // Checked out with recorded amount and no linked order -> 409 ROOM_HAS_OUTSTANDING_CHARGE
  await db.roomRental.update({
    where: { id: roomCRental.id },
    data: { roomChargeOrderId: null, amount: 90_000 },
  });
  const delUnlinkedCharge = await requestJson(
    base,
    'DELETE',
    `/api/v1/rooms/${roomC.id}`,
    adminSession.cookie,
  );
  assert.equal(delUnlinkedCharge.status, 409);
  assert.equal(delUnlinkedCharge.body.error.code, 'ROOM_HAS_OUTSTANDING_CHARGE');

  // A settled rental still prevents room deletion.
  await db.roomRental.update({
    where: { id: roomCRental.id },
    data: { roomChargeOrderId: paidOrder.id },
  });
  const delC = await requestJson(
    base,
    'DELETE',
    `/api/v1/rooms/${roomC.id}`,
    adminSession.cookie,
  );
  assert.equal(delC.status, 409);
  assert.equal(delC.body.error.code, 'ROOM_HAS_RENTAL_HISTORY');
  const retained = await requestJson(
    base,
    'GET',
    `/api/v1/rooms/${roomC.id}`,
    adminSession.cookie,
  );
  assert.equal(retained.status, 200);

  // Cancelled and no-show bookings without a rental do not block deletion.
  await db.roomBooking.createMany({
    data: [
      {
        roomId: roomSmall.id,
        contactName: 'Hist Cancelled',
        phone: '0900000078',
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: new Date('2026-12-01T10:00:00.000Z'),
        expectedCheckoutAt: new Date('2026-12-01T11:00:00.000Z'),
        status: 'CANCELLED',
      },
      {
        roomId: roomSmall.id,
        contactName: 'Hist NoShow',
        phone: '0900000079',
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: new Date('2026-12-01T12:00:00.000Z'),
        expectedCheckoutAt: new Date('2026-12-01T13:00:00.000Z'),
        status: 'NO_SHOW',
      },
    ],
  });

  const deletedUnused = await requestJson(
    base,
    'DELETE',
    `/api/v1/rooms/${roomSmall.id}`,
    adminSession.cookie,
  );
  assert.equal(deletedUnused.status, 204);

  // Soft-deleted room is excluded from list, detail, and public seam, and its code stays reserved
  const listAfterDelete = await requestJson(
    base,
    'GET',
    '/api/v1/rooms?search=R104',
    staffSession.cookie,
  );
  assert.equal(listAfterDelete.status, 200);
  assert.deepEqual(listAfterDelete.body.items, []);

  const detailDeleted = await requestJson(
    base,
    'GET',
    `/api/v1/rooms/${roomSmall.id}`,
    adminSession.cookie,
  );
  assert.equal(detailDeleted.status, 404);
  assert.equal(detailDeleted.body.error.code, 'ROOM_NOT_FOUND');

  await assert.rejects(
    () => transaction((tx) => lockRoomContext(tx, roomSmall.id)),
    (err) => err instanceof ApiError && err.code === 'ROOM_NOT_FOUND',
  );
  await assert.rejects(
    () => transaction((tx) => readEffectiveRoomPricing(tx, roomSmall.id)),
    (err) => err instanceof ApiError && err.code === 'ROOM_NOT_FOUND',
  );

  const reuseDeletedCode = await requestJson(
    base,
    'POST',
    '/api/v1/rooms',
    adminSession.cookie,
    {
      code: 'R104',
      name: 'Reused Code',
      capacity: 4,
      hourlyRate: 50_000,
      minimumDurationMinutes: 30,
    },
  );
  assert.equal(reuseDeletedCode.status, 409);
  assert.equal(reuseDeletedCode.body.error.code, 'ROOM_CODE_EXISTS');

  // --- 6. Exact audit row assertions ---
  const audits = await db.auditLog.findMany({
    where: { entityType: { in: ['study_rooms', 'room_bookings'] } },
    orderBy: { id: 'asc' },
  });
  const cancelAudit = audits.find(
    (row) => row.action === 'BOOKING_CANCELLED' && row.entityType === 'room_bookings',
  );
  assert.ok(cancelAudit);
  assert.equal(cancelAudit.employeeId, admin.id);
  assert.deepEqual(cancelAudit.entityKey, { id: bookingMiddle.id });
  assert.deepEqual(cancelAudit.details, {
    before: { status: 'HELD' },
    after: { status: 'CANCELLED' },
    reason: 'AC servicing',
  });

  const transferAudit = audits.find(
    (row) => row.action === 'RECORD_UPDATED' && row.entityType === 'room_bookings',
  );
  assert.ok(transferAudit);
  assert.equal(transferAudit.employeeId, admin.id);
  assert.deepEqual(transferAudit.entityKey, { id: bookingBoundaryStart.id });
  assert.deepEqual(transferAudit.details, {
    before: { roomId: roomA.id },
    after: { roomId: roomB.id },
  });

  for (const finalizedHold of [expiredMaintenanceHold, ongoingExpiredMaintenanceHold, displacedTargetHold]) {
    const releaseAudit = audits.find(
      (row) =>
        row.action === 'BOOKING_HOLD_RELEASED' &&
        row.entityType === 'room_bookings' &&
        (row.entityKey as { id?: number } | null)?.id === finalizedHold.id,
    );
    assert.ok(releaseAudit, `Expected BOOKING_HOLD_RELEASED audit for ${finalizedHold.id}`);
    assert.equal(releaseAudit.employeeId, admin.id);
    const details = releaseAudit.details as {
      before?: unknown;
      after?: unknown;
      holdGraceMinutes?: number;
    } | null;
    assert.deepEqual(details?.before, { status: 'HELD' });
    assert.deepEqual(details?.after, { status: 'NO_SHOW' });
    assert.equal(details?.holdGraceMinutes, 45);
  }

  const enterAudit = audits.find(
    (row) =>
      row.action === 'RECORD_UPDATED' &&
      row.entityType === 'study_rooms' &&
      (row.entityKey as { id?: number } | null)?.id === roomA.id &&
      (row.details as { after?: { status?: string } } | null)?.after?.status ===
        'MAINTENANCE',
  );
  assert.ok(enterAudit);
  assert.equal(enterAudit.employeeId, admin.id);
  assert.deepEqual(enterAudit.entityKey, { id: roomA.id });
  assert.deepEqual(enterAudit.details, {
    before: { status: 'ACTIVE' },
    after: { status: 'MAINTENANCE' },
  });

  // RECORD_CREATED from POST /api/v1/rooms
  const createAudit = audits.find(
    (row) =>
      row.action === 'RECORD_CREATED' &&
      row.entityType === 'study_rooms' &&
      (row.entityKey as { id?: number } | null)?.id === roomA.id,
  );
  assert.ok(createAudit);
  assert.equal(createAudit.employeeId, roomACreatorId);
  assert.deepEqual(createAudit.entityKey, { id: roomA.id });
  assert.equal(
    (createAudit.details as { after: { code: string } }).after.code,
    'R101',
  );

  // RECORD_UPDATED from PATCH /api/v1/rooms/{id}
  const repriceAudit = audits.find(
    (row) =>
      row.action === 'RECORD_UPDATED' &&
      row.entityType === 'study_rooms' &&
      (row.details as { after?: { name?: string } } | null)?.after?.name ===
        'Alpha Repriced',
  );
  assert.ok(repriceAudit);
  assert.equal(repriceAudit.employeeId, admin.id);
  assert.deepEqual(repriceAudit.entityKey, { id: roomA.id });
  const repriceDetails = repriceAudit.details as {
    before: { hourlyRate: number };
    after: { hourlyRate: number; name: string };
  };
  assert.equal(repriceDetails.before.hourlyRate, 60_000);
  assert.equal(repriceDetails.after.hourlyRate, 75_000);
  assert.equal(repriceDetails.after.name, 'Alpha Repriced');

  // RECORD_UPDATED from POST /api/v1/rooms/{id}/exit-maintenance
  const exitAudit = audits.find(
    (row) =>
      row.action === 'RECORD_UPDATED' &&
      row.entityType === 'study_rooms' &&
      (row.details as { before?: { status?: string } } | null)?.before?.status ===
        'MAINTENANCE' &&
      (row.details as { after?: { status?: string } } | null)?.after?.status ===
        'ACTIVE',
  );
  assert.ok(exitAudit);
  assert.equal(exitAudit.employeeId, admin.id);
  assert.deepEqual(exitAudit.entityKey, { id: roomA.id });
  assert.deepEqual(exitAudit.details, {
    before: { status: 'MAINTENANCE' },
    after: { status: 'ACTIVE' },
  });

  const softDeleteAudit = audits.find(
    (row) => row.action === 'RECORD_SOFT_DELETED' && row.entityType === 'study_rooms',
  );
  assert.ok(softDeleteAudit);
  assert.equal(softDeleteAudit.employeeId, admin.id);
  assert.deepEqual(softDeleteAudit.entityKey, { id: roomSmall.id });
  const delDetails = softDeleteAudit.details as {
    before: { deleted_at: string | null };
    after: { status: string; deleted_at: string };
  };
  assert.equal(delDetails.before.deleted_at, null);
  assert.equal(delDetails.after.status, 'MAINTENANCE');
  assert.ok(typeof delDetails.after.deleted_at === 'string');
});

test('study-room availability and interval conflict seam on isolated MySQL', async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);

  const day = '2027-01-15';
  const vn = (time: string, dayOffset = 0) =>
    new Date(Date.parse(`${day}T${time}+07:00`) + dayOffset * 86_400_000);
  const now = vn('12:00:00');
  const dayInterval = { start: vn('00:00:00'), end: vn('00:00:00', 1) };
  const window = (start: string, end: string) => ({
    start: vn(start),
    end: vn(end),
  });

  // This scenario fixes the reference instant at 12:00 and still expects holds booked earlier that
  // day to block, so it configures a day-long hold grace. Expiry itself is proven in the dedicated
  // hold-expiry scenario below with the default grace.
  await db.systemSetting.create({
    data: { key: 'bookings.hold_grace_minutes', value: '1440' },
  });

  const addRoom = (
    code: string,
    capacity = 4,
    status: 'ACTIVE' | 'MAINTENANCE' = 'ACTIVE',
  ) =>
    db.studyRoom.create({
      data: {
        code,
        name: `${code} Study`,
        capacity,
        hourlyRate: 60_000,
        minimumDurationMinutes: 60,
        status,
      },
    });

  const addBooking = (
    roomId: number,
    status: 'HELD' | 'CHECKED_IN' | 'CANCELLED' | 'NO_SHOW',
    start: Date,
    end: Date,
    contactName = 'Guest',
    phone = '0900000000',
  ) =>
    db.roomBooking.create({
      data: {
        roomId,
        contactName,
        phone,
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: start,
        expectedCheckoutAt: end,
        status,
      },
    });

  const addRental = (input: {
    roomId: number;
    checkedInAt: Date;
    expectedCheckoutAt: Date;
    checkedOutAt?: Date;
    readyConfirmedAt?: Date;
    roomBookingId?: number;
    contactName?: string;
    phone?: string;
  }) =>
    db.roomRental.create({
      data: {
        guestCount: 2,
        hourlyRate: 60_000,
        minimumDurationMinutes: 60,
        roundingMinutes: 15,
        ...input,
      },
    });

  const availability = (
    roomId: number,
    interval: { start: Date; end: Date } = dayInterval,
    guestCount = 1,
  ) =>
    transaction((tx) =>
      findRoomAvailability(tx, { interval, guestCount, roomId, now }),
    );
  const conflict = (
    roomId: number,
    interval: { start: Date; end: Date },
  ) => transaction((tx) => hasRoomIntervalConflict(tx, roomId, interval, now));

  // --- 1. A free room has no busy intervals, in a day query and in a window query ---
  const freeRoom = await addRoom('R201');
  const freeDay = await availability(freeRoom.id);
  assert.equal(freeDay.length, 1);
  assert.equal(freeDay[0]?.code, 'R201');
  assert.deepEqual(freeDay[0]?.busyIntervals, []);
  const freeWindow = await availability(freeRoom.id, window('10:00:00', '10:30:00'));
  assert.deepEqual(freeWindow[0]?.busyIntervals, []);
  assert.equal(await conflict(freeRoom.id, window('10:00:00', '11:00:00')), false);

  // --- 2. A HELD booking blocks exactly its half-open interval ---
  const heldRoom = await addRoom('R202');
  await addBooking(
    heldRoom.id,
    'HELD',
    vn('10:00:00'),
    vn('10:30:00'),
    'Held Guest',
    '0900000202',
  );
  assert.deepEqual(busyCells(await availability(heldRoom.id, window('10:00:00', '10:30:00'))), [
    ['BOOKING', vn('10:00:00').toISOString(), vn('10:30:00').toISOString()],
  ]);
  // The stored interval is reported whole, not clipped to the query window.
  assert.deepEqual(busyCells(await availability(heldRoom.id, window('10:15:00', '10:20:00'))), [
    ['BOOKING', vn('10:00:00').toISOString(), vn('10:30:00').toISOString()],
  ]);
  // The slot starting at the booking's end is free, and so is the slot before it starts.
  assert.deepEqual(busyCells(await availability(heldRoom.id, window('10:30:00', '11:00:00'))), []);
  assert.deepEqual(busyCells(await availability(heldRoom.id, window('09:30:00', '10:00:00'))), []);
  assert.equal(await conflict(heldRoom.id, window('09:30:00', '10:00:00')), false);
  assert.equal(await conflict(heldRoom.id, window('10:00:00', '10:30:00')), true);
  assert.equal(await conflict(heldRoom.id, window('10:30:00', '11:00:00')), false);
  // Two back-to-back bookings leave the cells between them free.
  const adjacentRoom = await addRoom('R203');
  await addBooking(adjacentRoom.id, 'HELD', vn('09:00:00'), vn('10:00:00'));
  await addBooking(adjacentRoom.id, 'HELD', vn('11:00:00'), vn('12:00:00'));
  assert.deepEqual(busyCells(await availability(adjacentRoom.id, window('10:00:00', '11:00:00'))), []);
  assert.equal(await conflict(adjacentRoom.id, window('10:00:00', '11:00:00')), false);
  assert.equal(await conflict(adjacentRoom.id, window('09:30:00', '10:30:00')), true);

  // --- 3. CHECKED_IN bookings and rentals block; completed stays free their cells ---
  const checkedInRoom = await addRoom('R204');
  const checkedInBooking = await addBooking(
    checkedInRoom.id,
    'CHECKED_IN',
    vn('09:00:00'),
    vn('13:00:00'),
    'Checked In Guest',
    '0900000204',
  );
  const checkedInRental = await addRental({
    roomId: checkedInRoom.id,
    roomBookingId: checkedInBooking.id,
    checkedInAt: vn('09:00:00'),
    expectedCheckoutAt: vn('13:00:00'),
  });
  // The active rental represents the checked-in stay, so the stay blocks once, not twice.
  assert.deepEqual(busyCells(await availability(checkedInRoom.id, window('09:00:00', '13:00:00'))), [
    ['RENTAL', vn('09:00:00').toISOString(), vn('13:00:00').toISOString()],
  ]);
  assert.equal(await conflict(checkedInRoom.id, window('12:00:00', '13:00:00')), true);
  assert.equal(await conflict(checkedInRoom.id, window('13:00:00', '13:30:00')), false);

  // A CHECKED_IN booking whose linked rental already checked out no longer blocks.
  const checkedOutRoom = await addRoom('R205');
  const closedBooking = await addBooking(
    checkedOutRoom.id,
    'CHECKED_IN',
    vn('09:00:00'),
    vn('13:00:00'),
    'Early Checkout Guest',
    '0900000205',
  );
  await addRental({
    roomId: checkedOutRoom.id,
    roomBookingId: closedBooking.id,
    checkedInAt: vn('09:00:00'),
    checkedOutAt: vn('09:30:00'),
    readyConfirmedAt: vn('09:35:00'),
    expectedCheckoutAt: vn('13:00:00'),
  });
  assert.deepEqual(busyCells(await availability(checkedOutRoom.id, window('09:00:00', '13:00:00'))), []);
  assert.equal(await conflict(checkedOutRoom.id, window('09:00:00', '13:00:00')), false);

  // A walk-in active rental blocks its planned interval.
  const rentalRoom = await addRoom('R206');
  await addRental({
    roomId: rentalRoom.id,
    contactName: 'Walk-in Guest',
    phone: '0900000206',
    checkedInAt: vn('08:00:00'),
    expectedCheckoutAt: vn('13:00:00'),
  });
  assert.deepEqual(busyCells(await availability(rentalRoom.id, window('08:00:00', '13:00:00'))), [
    ['RENTAL', vn('08:00:00').toISOString(), vn('13:00:00').toISOString()],
  ]);
  assert.equal(await conflict(rentalRoom.id, window('08:00:00', '09:00:00')), true);
  assert.equal(await conflict(rentalRoom.id, window('13:00:00', '14:00:00')), false);

  // An overrunning active rental stays busy through `now` without blocking later slots or future dates.
  const overrunRoom = await addRoom('R207');
  await addRental({
    roomId: overrunRoom.id,
    contactName: 'Overrunning Guest',
    phone: '0900000207',
    checkedInAt: vn('08:00:00', -1),
    expectedCheckoutAt: vn('09:00:00', -1),
  });
  assert.deepEqual(busyCells(await availability(overrunRoom.id)), [
    ['RENTAL', vn('08:00:00', -1).toISOString(), now.toISOString()],
  ]);
  assert.equal(await conflict(overrunRoom.id, window('11:00:00', '12:00:00')), true);
  assert.equal(await conflict(overrunRoom.id, window('12:00:00', '13:00:00')), false);
  assert.equal(
    await conflict(overrunRoom.id, { start: vn('10:00:00', 1), end: vn('11:00:00', 1) }),
    false,
  );
  assert.deepEqual(busyCells(await availability(overrunRoom.id, { start: vn('00:00:00', 1), end: vn('00:00:00', 2) })), []);

  // Cancelled and no-show bookings release their cells, and so does a completed rental.
  const releasedRoom = await addRoom('R208');
  await addBooking(releasedRoom.id, 'CANCELLED', vn('09:00:00'), vn('10:00:00'));
  await addBooking(releasedRoom.id, 'NO_SHOW', vn('11:00:00'), vn('12:00:00'));
  assert.deepEqual(busyCells(await availability(releasedRoom.id)), []);
  assert.equal(await conflict(releasedRoom.id, window('09:00:00', '10:00:00')), false);
  assert.equal(await conflict(releasedRoom.id, window('11:00:00', '12:00:00')), false);
  const completedRoom = await addRoom('R209');
  await addRental({
    roomId: completedRoom.id,
    contactName: 'Completed Guest',
    phone: '0900000209',
    checkedInAt: vn('09:00:00'),
    checkedOutAt: vn('09:30:00'),
    readyConfirmedAt: vn('09:35:00'),
    expectedCheckoutAt: vn('13:00:00'),
  });
  assert.deepEqual(busyCells(await availability(completedRoom.id)), []);
  assert.equal(await conflict(completedRoom.id, window('09:00:00', '10:00:00')), false);

  // --- 4. Reads perform no writes and answer inside the caller's transaction ---
  const countsBefore = {
    rooms: await db.studyRoom.count(),
    bookings: await db.roomBooking.count(),
    rentals: await db.roomRental.count(),
    audits: await db.auditLog.count(),
  };
  await availability(heldRoom.id);
  await conflict(heldRoom.id, window('10:00:00', '10:30:00'));
  assert.deepEqual(
    {
      rooms: await db.studyRoom.count(),
      bookings: await db.roomBooking.count(),
      rentals: await db.roomRental.count(),
      audits: await db.auditLog.count(),
    },
    countsBefore,
  );

  const rollback = new Error('rollback availability probe');
  await assert.rejects(
    transaction(async (tx) => {
      await tx.roomBooking.create({
        data: {
          roomId: freeRoom.id,
          contactName: 'Uncommitted Guest',
          phone: '0900000203',
          channel: 'ONLINE',
          guestCount: 2,
          expectedCheckinAt: vn('14:00:00'),
          expectedCheckoutAt: vn('15:00:00'),
          status: 'HELD',
        },
      });
      assert.equal(
        await hasRoomIntervalConflict(tx, freeRoom.id, window('14:00:00', '15:00:00')),
        true,
      );
      throw rollback;
    }),
    (error) => error === rollback,
  );
  assert.equal(await conflict(freeRoom.id, window('14:00:00', '15:00:00')), false);

  // --- 5. Soft-deleted, maintenance, and too-small rooms never appear ---
  const maintenanceRoom = await addRoom('R210', 4, 'MAINTENANCE');
  const deletedRoom = await addRoom('R211');
  await db.studyRoom.update({
    where: { id: deletedRoom.id },
    data: { status: 'MAINTENANCE', deletedAt: vn('00:00:00', -2) },
  });
  // The deletion marker alone excludes a room whose status still reads ACTIVE.
  const deletedActiveRoom = await addRoom('R212');
  await db.studyRoom.update({
    where: { id: deletedActiveRoom.id },
    data: { deletedAt: vn('00:00:00', -2) },
  });
  const smallRoom = await addRoom('R213', 2);

  assert.deepEqual(await availability(maintenanceRoom.id), []);
  assert.deepEqual(await availability(deletedRoom.id), []);
  assert.deepEqual(await availability(deletedActiveRoom.id), []);
  assert.deepEqual(await availability(smallRoom.id, dayInterval, 3), []);
  assert.deepEqual(
    (await availability(smallRoom.id, dayInterval, 2)).map((room) => room.code),
    ['R213'],
  );

  const serviceable = await transaction((tx) =>
    findRoomAvailability(tx, { interval: dayInterval, guestCount: 3, now }),
  );
  const listedCodes = new Set(serviceable.map((room) => room.code));
  for (const code of [
    'R201',
    'R202',
    'R203',
    'R204',
    'R205',
    'R206',
    'R207',
    'R208',
    'R209',
  ]) {
    assert.ok(listedCodes.has(code), `expected ${code} in the serviceable list`);
  }
  for (const code of ['R210', 'R211', 'R212', 'R213']) {
    assert.equal(listedCodes.has(code), false, `unexpected ${code} in the serviceable list`);
  }
  // A room with effective busy intervals still lists; window filtering belongs to the lookup layer.
  const listedHeld = serviceable.find((room) => room.code === 'R202');
  assert.equal(listedHeld?.busyIntervals.length, 1);

  // --- 6. Contact details and stay identifiers appear only when the caller asks ---
  const redacted = await transaction((tx) =>
    findRoomAvailability(tx, {
      interval: window('09:00:00', '13:00:00'),
      guestCount: 1,
      roomId: checkedInRoom.id,
      now,
    }),
  );
  assert.equal(redacted.length, 1);
  assert.deepEqual(redacted[0]?.busyIntervals, [
    { kind: 'RENTAL', startsAt: vn('09:00:00'), endsAt: vn('13:00:00') },
  ]);
  for (const busy of redacted[0]?.busyIntervals ?? []) {
    assert.deepEqual(
      Object.keys(busy).sort((left, right) => left.localeCompare(right)),
      ['endsAt', 'kind', 'startsAt'],
    );
  }

  const withContacts = await transaction((tx) =>
    findRoomAvailability(tx, {
      interval: window('09:00:00', '13:00:00'),
      guestCount: 1,
      roomId: checkedInRoom.id,
      includeContacts: true,
      now,
    }),
  );
  assert.deepEqual(withContacts[0]?.busyIntervals, [
    {
      kind: 'RENTAL',
      status: 'IN_USE',
      startsAt: vn('09:00:00'),
      endsAt: vn('13:00:00'),
      bookingId: checkedInBooking.id,
      rentalId: checkedInRental.id,
      contactName: 'Checked In Guest',
      phone: '0900000204',
    },
  ]);

  // Restore the default hold grace for the scenarios that follow.
  await db.systemSetting.delete({
    where: { key: 'bookings.hold_grace_minutes' },
  });
});

test('staff study-room availability with representative contacts on isolated MySQL', async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);

  // Two days ahead keeps the requested day in the future whatever the wall clock says.
  const day = vietnamDate(new Date(Date.now() + 2 * MILLISECONDS_PER_DAY));
  const at = (time: string) => new Date(`${day}T${time}+07:00`);

  // A 60-guest party isolates these rooms from every earlier scenario in the shared schema.
  const guestCount = 60;
  const addRoom = (
    code: string,
    capacity: number,
    hourlyRate: number,
    status: 'ACTIVE' | 'MAINTENANCE' = 'ACTIVE',
  ) =>
    db.studyRoom.create({
      data: {
        code,
        name: `${code} Study`,
        capacity,
        hourlyRate,
        minimumDurationMinutes: 60,
        status,
      },
    });
  const addBooking = (
    roomId: number,
    status: 'HELD' | 'CHECKED_IN',
    start: string,
    end: string,
    contactName: string,
    phone: string,
  ) =>
    db.roomBooking.create({
      data: {
        roomId,
        contactName,
        phone,
        channel: 'STAFF_ASSISTED',
        guestCount: 2,
        expectedCheckinAt: at(start),
        expectedCheckoutAt: at(end),
        status,
      },
    });
  const addRental = (input: {
    roomId: number;
    checkedInAt: string;
    expectedCheckoutAt: string;
    roomBookingId?: number;
    contactName?: string;
    phone?: string;
  }) =>
    db.roomRental.create({
      data: {
        roomId: input.roomId,
        roomBookingId: input.roomBookingId,
        contactName: input.contactName,
        phone: input.phone,
        guestCount: 2,
        checkedInAt: at(input.checkedInAt),
        expectedCheckoutAt: at(input.expectedCheckoutAt),
        hourlyRate: 60_000,
        minimumDurationMinutes: 60,
        roundingMinutes: 15,
      },
    });

  const roomsManage = await db.permission.upsert({
    where: { code: 'rooms.manage' },
    create: { code: 'rooms.manage' },
    update: {},
  });
  const salesManage = await db.permission.upsert({
    where: { code: 'sales.manage' },
    create: { code: 'sales.manage' },
    update: {},
  });
  const eventsManage = await db.permission.upsert({
    where: { code: 'events.manage' },
    create: { code: 'events.manage' },
    update: {},
  });
  const password = 'test-Availability-123';
  const passwordHash = await hashPassword(password);
  const addStaff = async (
    username: string,
    roleName: 'ADMIN' | 'SALES_STAFF' | 'EVENT_STAFF',
    permissionId: number,
  ) => {
    // Earlier scenarios own the ADMIN and SALES_STAFF roles; grant the permission they lack.
    const role = await db.role.upsert({
      where: { name: roleName },
      create: { name: roleName },
      update: {},
    });
    await db.rolePermission.upsert({
      where: { roleId_permissionId: { roleId: role.id, permissionId } },
      create: { roleId: role.id, permissionId },
      update: {},
    });
    await db.employee.create({
      data: {
        username,
        fullName: `${username} Staff`,
        email: `${username}@example.test`,
        passwordHash,
        status: 'ACTIVE',
        employeeRoles: { create: { roleId: role.id } },
      },
    });
  };
  await addStaff('availability-admin', 'ADMIN', roomsManage.id);
  await addStaff('availability-sales', 'SALES_STAFF', salesManage.id);
  await addStaff('availability-events', 'EVENT_STAFF', eventsManage.id);

  const freeRoom = await addRoom('S401', 60, 50_000);
  const heldRoom = await addRoom('S402', 62, 70_000);
  const checkedInRoom = await addRoom('S403', 64, 90_000);
  const rentalRoom = await addRoom('S404', 66, 30_000);
  const orderingRoom = await addRoom('S405', 68, 40_000);
  const smallRoom = await addRoom('S406', 40, 60_000);
  const maintenanceRoom = await addRoom('S407', 60, 60_000, 'MAINTENANCE');
  const deletedRoom = await addRoom('S408', 60, 60_000);
  await db.studyRoom.update({
    where: { id: deletedRoom.id },
    data: { deletedAt: at('00:00:00') },
  });
  const roundingRoom = await addRoom('S409', 70, 60_000);
  await db.studyRoom.update({
    where: { id: freeRoom.id },
    data: { amenities: 'WiFi, Projector' },
  });

  const heldBooking = await addBooking(
    heldRoom.id,
    'HELD',
    '09:00:00',
    '10:00:00',
    'Held Contact',
    '0900000402',
  );
  const checkedInBooking = await addBooking(
    checkedInRoom.id,
    'CHECKED_IN',
    '12:00:00',
    '15:00:00',
    'Booking Contact',
    '0900000403',
  );
  const linkedRental = await addRental({
    roomId: checkedInRoom.id,
    roomBookingId: checkedInBooking.id,
    checkedInAt: '12:00:00',
    expectedCheckoutAt: '14:00:00',
  });
  const walkInRental = await addRental({
    roomId: rentalRoom.id,
    checkedInAt: '14:00:00',
    expectedCheckoutAt: '15:30:00',
    contactName: 'Walk-in Contact',
    phone: '0900000404',
  });
  const firstCreated = await addBooking(
    orderingRoom.id,
    'HELD',
    '09:00:00',
    '11:00:00',
    'First Created',
    '0900000451',
  );
  const secondCreated = await addBooking(
    orderingRoom.id,
    'HELD',
    '09:00:00',
    '10:00:00',
    'Second Created',
    '0900000452',
  );
  const thirdCreated = await addBooking(
    orderingRoom.id,
    'HELD',
    '08:30:00',
    '09:00:00',
    'Third Created',
    '0900000453',
  );

  await db.systemSetting.upsert({
    where: { key: 'rooms.rounding_minutes' },
    create: { key: 'rooms.rounding_minutes', value: '30' },
    update: { value: '30' },
  });
  await db.systemSetting.upsert({
    where: { key: `rooms.${roundingRoom.id}.rounding_minutes` },
    create: { key: `rooms.${roundingRoom.id}.rounding_minutes`, value: '45' },
    update: { value: '45' },
  });

  const base = await serve(createApp(), context);
  const adminSession = await login(base, 'availability-admin', password);
  const salesSession = await login(base, 'availability-sales', password);
  const eventSession = await login(base, 'availability-events', password);

  const getStaffAvailability = (query: string, cookie: string) =>
    requestJson(base, 'GET', `/api/v1/rooms/availability?${query}`, cookie);
  const getPublicAvailability = (query: string) =>
    requestJson(base, 'GET', `/api/v1/public/rooms/availability?${query}`);

  type BusyInterval = {
    kind: 'BOOKING' | 'RENTAL';
    status: 'HELD' | 'IN_USE';
    bookingId?: number;
    bookingCode?: string;
    rentalId?: number;
    startsAt: string;
    endsAt: string;
    contactName: string | null;
    phone: string | null;
  };
  type AvailabilityItem = {
    id: number;
    code: string;
    capacity: number;
    hourlyRate: number;
    minimumDurationMinutes: number;
    amenities: string | null;
    roundingMinutes: number;
    slots: { startTime: string; available: boolean }[];
    estimate: { amount: number; billableMinutes: number; roundingMinutes: number } | null;
    busyIntervals?: BusyInterval[];
  };
  const roomOf = (items: AvailabilityItem[], code: string) => {
    const room = items.find((item) => item.code === code);
    assert.ok(room, code);
    return room;
  };
  /** Counter-readable stay reference published beside a booking ID. */
  const stayCode = (bookingId: number) =>
    `DP${String(bookingId).padStart(3, '0')}`;
  const defaultQuery = `date=${day}&guestCount=${guestCount}`;

  // --- 1. Session and any-of authorization ---
  const anonymous = await requestJson(
    base,
    'GET',
    `/api/v1/rooms/availability?${defaultQuery}`,
  );
  assert.equal(anonymous.status, 401);
  assert.equal(anonymous.body.error.code, 'SESSION_REQUIRED');
  assert.equal(anonymous.headers.get('cache-control'), 'private, no-store');

  const forbidden = await getStaffAvailability(defaultQuery, eventSession.cookie);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, 'FORBIDDEN');

  const adminStartedAt = Date.now();
  const admin = await getStaffAvailability(defaultQuery, adminSession.cookie);
  const adminFinishedAt = Date.now();
  assert.equal(admin.status, 200);
  assert.equal(admin.headers.get('cache-control'), 'private, no-store');
  const salesStartedAt = Date.now();
  const sales = await getStaffAvailability(defaultQuery, salesSession.cookie);
  const salesFinishedAt = Date.now();
  assert.equal(sales.status, 200);
  expectAvailabilityDayEnvelope(sales.body, salesStartedAt, salesFinishedAt);
  assert.deepEqual(
    withoutBookingWindow(sales.body),
    withoutBookingWindow(admin.body),
  );

  // --- 2. Same serviceable set, grid, and envelope as the anonymous calendar ---
  const publicStartedAt = Date.now();
  const publicCalendar = await getPublicAvailability(defaultQuery);
  const publicFinishedAt = Date.now();
  assert.equal(publicCalendar.status, 200);
  assert.deepEqual(
    admin.body.items.map((room: AvailabilityItem) => room.code),
    ['S401', 'S402', 'S403', 'S404', 'S405', 'S409'],
  );
  assert.deepEqual(admin.body.pagination, {
    page: 1,
    pageSize: 10,
    totalItems: 6,
    totalPages: 1,
  });
  assert.equal(admin.body.window, null);
  assert.equal(admin.body.timeZone, 'Asia/Ho_Chi_Minh');
  expectAvailabilityDayEnvelope(admin.body, adminStartedAt, adminFinishedAt);
  expectAvailabilityDayEnvelope(publicCalendar.body, publicStartedAt, publicFinishedAt);
  assert.match(admin.body.advisoryNote, /confirmed only when the booking is created/i);
  assert.equal(admin.body.emptyMessage, null);
  for (const room of admin.body.items as AvailabilityItem[]) {
    assert.equal(room.slots.length, 32);
    assert.equal(room.estimate, null);
    assert.ok(Array.isArray(room.busyIntervals));
  }
  // Amenities travel on both calendars, and the staff filter narrows the same serviceable set.
  assert.equal(roomOf(admin.body.items, 'S401').amenities, 'WiFi, Projector');
  assert.equal(roomOf(admin.body.items, 'S402').amenities, null);
  const amenitiesQuery = `${defaultQuery}&amenities=WIFI,projector`;
  const staffAmenities = await getStaffAvailability(amenitiesQuery, adminSession.cookie);
  assert.equal(staffAmenities.status, 200);
  assert.deepEqual(
    staffAmenities.body.items.map((room: AvailabilityItem) => room.code),
    ['S401'],
  );
  const publicAmenities = await getPublicAvailability(amenitiesQuery);
  assert.equal(publicAmenities.status, 200);
  assert.deepEqual(
    publicAmenities.body.items.map((room: AvailabilityItem) => room.code),
    ['S401'],
  );

  // Public and staff calendars agree on availability and differ only in busy intervals.
  assert.deepEqual(
    publicCalendar.body.items.map((room: AvailabilityItem) => room.code),
    admin.body.items.map((room: AvailabilityItem) => room.code),
  );
  assert.deepEqual(
    withoutBookingWindow({ ...publicCalendar.body, items: [] }),
    withoutBookingWindow({ ...admin.body, items: [] }),
  );
  for (const publicRoom of publicCalendar.body.items as AvailabilityItem[]) {
    const { busyIntervals, ...staffRoom } = roomOf(
      admin.body.items as AvailabilityItem[],
      publicRoom.code,
    );
    assert.deepEqual(staffRoom, publicRoom, publicRoom.code);
    assert.ok(busyIntervals !== undefined);
  }
  for (const banned of ['busyIntervals', 'contactName', 'phone', 'bookingId', 'bookingCode', 'rentalId']) {
    assert.equal(JSON.stringify(publicCalendar.body).includes(banned), false, banned);
  }

  // --- 3. Occupying stays with representative contacts ---
  assert.deepEqual(roomOf(admin.body.items, 'S401').busyIntervals, []);
  assert.deepEqual(roomOf(admin.body.items, 'S402').busyIntervals, [
    {
      kind: 'BOOKING',
      status: 'HELD',
      bookingId: heldBooking.id,
      bookingCode: stayCode(heldBooking.id),
      startsAt: at('09:00:00').toISOString(),
      endsAt: at('10:00:00').toISOString(),
      contactName: 'Held Contact',
      phone: '0900000402',
    },
  ]);

  // A checked-in stay with an active rental appears once, as the rental that represents it,
  // which inherits the booking reference and falls back to the booking contact.
  assert.deepEqual(roomOf(admin.body.items, 'S403').busyIntervals, [
    {
      kind: 'RENTAL',
      status: 'IN_USE',
      bookingId: checkedInBooking.id,
      bookingCode: stayCode(checkedInBooking.id),
      rentalId: linkedRental.id,
      startsAt: at('12:00:00').toISOString(),
      endsAt: at('14:00:00').toISOString(),
      contactName: 'Booking Contact',
      phone: '0900000403',
    },
  ]);

  assert.deepEqual(roomOf(admin.body.items, 'S404').busyIntervals, [
    {
      kind: 'RENTAL',
      status: 'IN_USE',
      rentalId: walkInRental.id,
      startsAt: at('14:00:00').toISOString(),
      endsAt: at('15:30:00').toISOString(),
      contactName: 'Walk-in Contact',
      phone: '0900000404',
    },
  ]);

  // Start time first, then stay ID: the third hold opens the day, and of the two holds at
  // 09:00 the one created first comes first even though it ends later.
  assert.deepEqual(
    (roomOf(admin.body.items, 'S405').busyIntervals ?? []).map((busy) => busy.bookingId),
    [thirdCreated.id, firstCreated.id, secondCreated.id],
  );
  const repeated = await getStaffAvailability(defaultQuery, adminSession.cookie);
  assert.deepEqual(repeated.body.items, admin.body.items);

  // --- 4. Window filtering and estimates match the anonymous calendar ---
  const windowQuery = `${defaultQuery}&startTime=09:00&endTime=10:00`;
  const staffWindow = await getStaffAvailability(windowQuery, adminSession.cookie);
  assert.equal(staffWindow.status, 200);
  assert.deepEqual(staffWindow.body.window, {
    startTime: '09:00',
    endTime: '10:00',
    startsAt: at('09:00').toISOString(),
    endsAt: at('10:00').toISOString(),
  });
  const windowCodes = (body: { items: AvailabilityItem[] }) =>
    body.items.map((room) => room.code);
  assert.deepEqual(windowCodes(staffWindow.body), ['S401', 'S403', 'S404', 'S409']);
  const publicWindow = await getPublicAvailability(windowQuery);
  assert.ok(publicWindow.body);
  assert.deepEqual(windowCodes(publicWindow.body), windowCodes(staffWindow.body));
  assert.deepEqual(
    roomOf(staffWindow.body.items, 'S409').estimate,
    roomOf(publicWindow.body.items, 'S409').estimate,
  );
  assert.deepEqual(roomOf(staffWindow.body.items, 'S409').estimate, {
    amount: 90_000,
    billableMinutes: 90,
    roundingMinutes: 45,
    minimumDurationMinutes: 60,
    estimated: true,
  });

  // --- 5. Validation and paging behave like the public lookup ---
  await Promise.all(
    [
      `date=${day}`,
      `guestCount=${guestCount}`,
      `${defaultQuery}&pageSize=51`,
      `${defaultQuery}&sort=id.asc`,
      `${defaultQuery}&unknown=1`,
      `${defaultQuery}&startTime=09:00`,
    ].map(async (query) => {
      const invalid = await getStaffAvailability(query, adminSession.cookie);
      assert.equal(invalid.status, 400, query);
      assert.equal(invalid.body.error.code, 'INVALID_INPUT', query);
    }),
  );

  const pastEnd = await getStaffAvailability(
    `${defaultQuery}&page=9`,
    adminSession.cookie,
  );
  assert.equal(pastEnd.status, 200);
  assert.deepEqual(pastEnd.body.items, []);
  assert.match(pastEnd.body.emptyMessage, /change/i);
  assert.deepEqual(pastEnd.body.pagination, {
    page: 9,
    pageSize: 10,
    totalItems: 6,
    totalPages: 1,
  });

  // --- 6. Staff review reaches past opening days that the anonymous calendar rejects ---
  const pastDay = '2020-01-01';
  const pastQuery = `date=${pastDay}&guestCount=${guestCount}&startTime=09:00&endTime=10:00`;
  const publicPast = await getPublicAvailability(pastQuery);
  assert.equal(publicPast.status, 400);
  assert.equal(publicPast.body.error.code, 'INVALID_INPUT');

  const staffPast = await getStaffAvailability(pastQuery, adminSession.cookie);
  assert.equal(staffPast.status, 200);
  assert.equal(staffPast.body.date, pastDay);
  assert.deepEqual(staffPast.body.window, {
    startTime: '09:00',
    endTime: '10:00',
    startsAt: new Date(`${pastDay}T09:00:00+07:00`).toISOString(),
    endsAt: new Date(`${pastDay}T10:00:00+07:00`).toISOString(),
  });
  // No stay overlaps that past day, so every serviceable room stays available.
  assert.deepEqual(windowCodes(staffPast.body), [
    'S401',
    'S402',
    'S403',
    'S404',
    'S405',
    'S409',
  ]);
  for (const room of staffPast.body.items as AvailabilityItem[]) {
    assert.ok(room.slots.every((slot) => slot.available), room.code);
  }

  // No room outside the serviceable set ever appears, and every earlier room stays excluded.
  const allCodes = new Set(windowCodes(admin.body));
  for (const code of [smallRoom.code, maintenanceRoom.code, deletedRoom.code]) {
    assert.equal(allCodes.has(code), false, code);
  }
  assert.equal(allCodes.has(freeRoom.code), true);
});

test('public study-room availability calendar on isolated MySQL', async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);

  // Two days ahead keeps the requested day in the future whatever the wall clock says.
  const day = vietnamDate(new Date(Date.now() + 2 * MILLISECONDS_PER_DAY));
  const at = (time: string) => new Date(`${day}T${time}+07:00`);

  // This scenario asks for a 200-guest party. Earlier scenarios seat at most 8 guests, so the
  // capacity filter alone isolates these rooms from the shared disposable schema.
  const guestCount = 200;
  const addRoom = (code: string, capacity: number, hourlyRate: number) =>
    db.studyRoom.create({
      data: {
        code,
        name: `${code} Study`,
        capacity,
        hourlyRate,
        minimumDurationMinutes: 60,
        status: 'ACTIVE',
      },
    });

  const addBooking = (
    roomId: number,
    status: 'HELD' | 'CHECKED_IN' | 'CANCELLED' | 'NO_SHOW',
    start: string,
    end: string,
  ) =>
    db.roomBooking.create({
      data: {
        roomId,
        contactName: `Guest ${roomId}`,
        phone: `09000003${roomId}`,
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: at(start),
        expectedCheckoutAt: at(end),
        status,
      },
    });

  const freeRoom = await addRoom('A301', 200, 50_000);
  const heldRoom = await addRoom('A302', 220, 70_000);
  const checkedInRoom = await addRoom('A303', 240, 90_000);
  const rentalRoom = await addRoom('A304', 250, 30_000);
  const releasedRoom = await addRoom('A308', 210, 120_000);
  const smallRoom = await addRoom('A305', 150, 60_000);
  const maintenanceRoom = await addRoom('A306', 200, 60_000);
  await db.studyRoom.update({
    where: { id: maintenanceRoom.id },
    data: { status: 'MAINTENANCE' },
  });
  const deletedRoom = await addRoom('A307', 200, 60_000);
  await db.studyRoom.update({
    where: { id: deletedRoom.id },
    data: { deletedAt: at('00:00:00') },
  });

  // Adjacent holds: only the two held cells are busy, the boundary cell stays free.
  await addBooking(heldRoom.id, 'HELD', '09:00:00', '10:00:00');
  await addBooking(heldRoom.id, 'HELD', '10:00:00', '10:30:00');

  const checkedInBooking = await addBooking(
    checkedInRoom.id,
    'CHECKED_IN',
    '12:00:00',
    '15:00:00',
  );
  await db.roomRental.create({
    data: {
      roomBookingId: checkedInBooking.id,
      roomId: checkedInRoom.id,
      guestCount: 2,
      checkedInAt: at('12:00:00'),
      expectedCheckoutAt: at('14:00:00'),
      hourlyRate: 90_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
    },
  });

  await db.roomRental.create({
    data: {
      roomId: rentalRoom.id,
      contactName: 'Walk-in Guest',
      phone: '0900000304',
      guestCount: 2,
      checkedInAt: at('14:00:00'),
      expectedCheckoutAt: at('15:30:00'),
      hourlyRate: 30_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
    },
  });

  // Released stays free their cells: cancelled, no-show, and a completed rental.
  await addBooking(releasedRoom.id, 'CANCELLED', '09:00:00', '10:00:00');
  await addBooking(releasedRoom.id, 'NO_SHOW', '11:00:00', '12:00:00');
  await db.roomRental.create({
    data: {
      roomId: releasedRoom.id,
      contactName: 'Completed Guest',
      phone: '0900000308',
      guestCount: 2,
      checkedInAt: at('13:00:00'),
      checkedOutAt: at('13:30:00'),
      readyConfirmedAt: at('13:35:00'),
      expectedCheckoutAt: at('14:00:00'),
      hourlyRate: 120_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
    },
  });

  await db.systemSetting.upsert({
    where: { key: 'rooms.rounding_minutes' },
    create: { key: 'rooms.rounding_minutes', value: '30' },
    update: { value: '30' },
  });
  await db.systemSetting.upsert({
    where: { key: `rooms.${heldRoom.id}.rounding_minutes` },
    create: { key: `rooms.${heldRoom.id}.rounding_minutes`, value: '10' },
    update: { value: '10' },
  });

  const base = await serve(createApp(), context);
  const getAvailability = async (query: string) => {
    const response = await fetch(
      `${base}/api/v1/public/rooms/availability?${query}`,
    );
    const text = await response.text();
    return {
      status: response.status,
      headers: response.headers,
      text,
      body: text ? JSON.parse(text) : null,
    };
  };
  const defaultQuery = `date=${day}&guestCount=${guestCount}`;
  type AvailabilityEstimate = {
    amount: number;
    billableMinutes: number;
    roundingMinutes: number;
    minimumDurationMinutes: number;
    estimated: true;
  } | null;
  type AvailabilityRoom = {
    id: number;
    code: string;
    name: string;
    capacity: number;
    hourlyRate: number;
    minimumDurationMinutes: number;
    roundingMinutes: number;
    slots: {
      startTime: string;
      endTime: string;
      startsAt: string;
      endsAt: string;
      available: boolean;
    }[];
    estimate: AvailabilityEstimate;
  };
  const busyStartTimes = (room: AvailabilityRoom) =>
    room.slots.filter((slot) => !slot.available).map((slot) => slot.startTime);

  // --- 1. Envelope, caching, privacy, and the default page ---
  const calendarStartedAt = Date.now();
  const calendar = await getAvailability(defaultQuery);
  const calendarFinishedAt = Date.now();
  assert.equal(calendar.status, 200);
  assert.equal(calendar.headers.get('cache-control'), 'private, no-store');
  assert.equal(calendar.body.date, day);
  assert.equal(calendar.body.timeZone, 'Asia/Ho_Chi_Minh');
  expectAvailabilityDayEnvelope(calendar.body, calendarStartedAt, calendarFinishedAt);
  assert.equal(calendar.body.window, null);
  assert.match(
    calendar.body.advisoryNote,
    /confirmed only when the booking is created/i,
  );
  assert.equal(calendar.body.emptyMessage, null);
  assert.deepEqual(calendar.body.pagination, {
    page: 1,
    pageSize: 10,
    totalItems: 5,
    totalPages: 1,
  });
  const rooms: AvailabilityRoom[] = calendar.body.items;
  assert.deepEqual(
    rooms.map((room) => room.code),
    ['A301', 'A302', 'A303', 'A304', 'A308'],
  );

  for (const room of rooms) {
    assert.deepEqual(
      Object.keys(room).sort((left, right) => left.localeCompare(right)),
      [
        'amenities',
        'capacity',
        'code',
        'estimate',
        'hourlyRate',
        'id',
        'minimumDurationMinutes',
        'name',
        'roundingMinutes',
        'slots',
      ],
    );
    assert.equal(room.estimate, null);
    assert.equal(room.slots.length, 32);
    for (let index = 1; index < room.slots.length; index += 1) {
      assert.equal(room.slots[index]?.startsAt, room.slots[index - 1]?.endsAt);
    }
    assert.equal(room.slots[0]?.startTime, '07:00');
    assert.equal(room.slots[31]?.endTime, '23:00');
  }
  // No guest contact detail or stay identifier crosses the anonymous boundary.
  for (const banned of ['contactName', 'phone', 'email', 'deletedAt', 'bookingId', 'bookingCode', 'rentalId']) {
    assert.doesNotMatch(calendar.text, new RegExp(banned));
  }
  // Every seeded contact value, including the walk-in and completed-rental phones, stays absent.
  for (const phone of [
    `09000003${heldRoom.id}`,
    `09000003${checkedInRoom.id}`,
    `09000003${releasedRoom.id}`,
    '0900000304',
    '0900000308',
  ]) {
    assert.equal(calendar.text.includes(phone), false, phone);
  }

  // --- 2. Busy marking across booking and rental states ---
  const roomsByCode = new Map(rooms.map((room) => [room.code, room]));
  const roomOf = (code: string) => {
    const room = roomsByCode.get(code);
    assert.ok(room, code);
    return room;
  };
  assert.deepEqual(busyStartTimes(roomOf('A301')), []);
  assert.deepEqual(busyStartTimes(roomOf('A302')), ['09:00', '09:30', '10:00']);
  // The checked-in stay blocks once, through the live rental that planned checkout at 14:00,
  // rather than through both the rental and the booking's original 15:00 plan.
  assert.deepEqual(busyStartTimes(roomOf('A303')), [
    '12:00',
    '12:30',
    '13:00',
    '13:30',
  ]);
  assert.deepEqual(busyStartTimes(roomOf('A304')), ['14:00', '14:30', '15:00']);
  assert.deepEqual(busyStartTimes(roomOf('A308')), []);

  // --- 3. Rounding policy: global setting, per-room override, 15-minute fallback ---
  assert.equal(roomOf('A301').roundingMinutes, 30);
  assert.equal(roomOf('A302').roundingMinutes, 10);
  assert.equal(roomOf('A303').roundingMinutes, 30);
  await db.systemSetting.delete({ where: { key: 'rooms.rounding_minutes' } });
  await db.systemSetting.delete({
    where: { key: `rooms.${heldRoom.id}.rounding_minutes` },
  });
  const fallback = await getAvailability(defaultQuery);
  assert.equal(fallback.status, 200);
  for (const room of fallback.body.items) {
    assert.equal(room.roundingMinutes, 15);
  }

  // --- 4. Sorting and paging share one filter and one snapshot ---
  const byCapacity = await getAvailability(`${defaultQuery}&sort=capacity.desc`);
  assert.deepEqual(
    byCapacity.body.items.map((room: { code: string }) => room.code),
    ['A304', 'A303', 'A302', 'A308', 'A301'],
  );
  const byRate = await getAvailability(`${defaultQuery}&sort=hourlyRate.asc`);
  assert.deepEqual(
    byRate.body.items.map((room: { code: string }) => room.code),
    ['A304', 'A301', 'A302', 'A303', 'A308'],
  );
  const byCodeDesc = await getAvailability(`${defaultQuery}&sort=code.desc`);
  assert.deepEqual(
    byCodeDesc.body.items.map((room: { code: string }) => room.code),
    ['A308', 'A304', 'A303', 'A302', 'A301'],
  );

  const secondPage = await getAvailability(`${defaultQuery}&pageSize=2&page=2`);
  assert.equal(secondPage.status, 200);
  assert.deepEqual(
    secondPage.body.items.map((room: { code: string }) => room.code),
    ['A303', 'A304'],
  );
  assert.deepEqual(secondPage.body.pagination, {
    page: 2,
    pageSize: 2,
    totalItems: 5,
    totalPages: 3,
  });

  const pastEnd = await getAvailability(`${defaultQuery}&page=9`);
  assert.equal(pastEnd.status, 200);
  assert.deepEqual(pastEnd.body.items, []);
  assert.deepEqual(pastEnd.body.pagination, {
    page: 9,
    pageSize: 10,
    totalItems: 5,
    totalPages: 1,
  });
  assert.match(pastEnd.body.emptyMessage, /change/i);

  // --- 5. An empty result prompts the caller to adjust filters ---
  const empty = await getAvailability(`date=${day}&guestCount=255`);
  assert.equal(empty.status, 200);
  assert.deepEqual(empty.body.items, []);
  assert.deepEqual(empty.body.pagination, {
    page: 1,
    pageSize: 10,
    totalItems: 0,
    totalPages: 0,
  });
  assert.match(empty.body.emptyMessage, /change/i);

  // --- 6. An invalid stored rounding policy fails loudly ---
  await db.systemSetting.create({
    data: { key: `rooms.${checkedInRoom.id}.rounding_minutes`, value: 'abc' },
  });
  const invalidPolicy = await getAvailability(defaultQuery);
  assert.equal(invalidPolicy.status, 500);
  assert.equal(invalidPolicy.body.error.code, 'ROOM_POLICY_INVALID');
  await db.systemSetting.delete({
    where: { key: `rooms.${checkedInRoom.id}.rounding_minutes` },
  });
  assert.equal((await getAvailability(defaultQuery)).status, 200);

  // A usable override still wins over the global value, proving the failure was the stored value.
  await db.systemSetting.create({
    data: { key: `rooms.${checkedInRoom.id}.rounding_minutes`, value: '45' },
  });
  const overridden = await getAvailability(defaultQuery);
  assert.equal(
    overridden.body.items.find((room: { code: string }) => room.code === 'A303')
      .roundingMinutes,
    45,
  );

  // A stored key that only the database collation matches, such as a trailing space, is not a
  // room override: reading it as the global value would publish its 5 minutes for every room.
  const variantKey = `rooms.${releasedRoom.id}.rounding_minutes `;
  await db.systemSetting.create({ data: { key: variantKey, value: '5' } });
  const variant = await getAvailability(defaultQuery);
  assert.equal(variant.status, 200);
  const plainRoom = variant.body.items.find(
    (room: { code: string }) => room.code === 'A308',
  );
  assert.ok(plainRoom);
  assert.equal(plainRoom.roundingMinutes, 15);
  await db.systemSetting.delete({ where: { key: variantKey } });

  // Rooms outside the serviceable set never appear in any page.
  const allCodes = new Set<string>(
    overridden.body.items.map((room: { code: string }) => room.code),
  );
  for (const code of [smallRoom.code, maintenanceRoom.code, deletedRoom.code]) {
    assert.equal(allCodes.has(code), false, code);
  }
  assert.equal(allCodes.has(freeRoom.code), true);

  // --- 7. A time window excludes conflicts before paging and estimates the price ---
  const adjacentWindowRoom = await addRoom('A309', 255, 40_000);
  await addBooking(adjacentWindowRoom.id, 'HELD', '09:00:00', '10:00:00');
  await addBooking(adjacentWindowRoom.id, 'HELD', '11:00:00', '12:00:00');
  // A CHECKED_IN booking whose linked rental already checked out no longer blocks its window.
  const closedWindowBooking = await addBooking(
    releasedRoom.id,
    'CHECKED_IN',
    '15:00:00',
    '17:00:00',
  );
  await db.roomRental.create({
    data: {
      roomBookingId: closedWindowBooking.id,
      roomId: releasedRoom.id,
      guestCount: 2,
      checkedInAt: at('15:00:00'),
      checkedOutAt: at('15:30:00'),
      readyConfirmedAt: at('15:35:00'),
      expectedCheckoutAt: at('17:00:00'),
      hourlyRate: 120_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
    },
  });

  const windowQuery = (startTime: string, endTime: string, extra = '') =>
    getAvailability(
      `date=${day}&guestCount=${guestCount}&startTime=${startTime}&endTime=${endTime}${extra}`,
    );
  const windowCodes = (body: { items: { code: string }[] }) =>
    body.items.map((room) => room.code);

  // The envelope echoes the window, keeps the full day grid, and adds an estimate.
  const heldWindow = await windowQuery('09:30', '10:00');
  assert.equal(heldWindow.status, 200);
  assert.deepEqual(heldWindow.body.window, {
    startTime: '09:30',
    endTime: '10:00',
    startsAt: at('09:30').toISOString(),
    endsAt: at('10:00').toISOString(),
  });
  for (const room of heldWindow.body.items as AvailabilityRoom[]) {
    assert.equal(room.slots.length, 32);
    assert.notEqual(room.estimate, null);
  }

  // HELD, active CHECKED_IN, and active rental rooms are excluded; released stays are not.
  assert.equal(windowCodes(heldWindow.body).includes('A302'), false);
  assert.equal(
    windowCodes((await windowQuery('12:00', '12:30')).body).includes('A303'),
    false,
  );
  assert.equal(
    windowCodes((await windowQuery('14:30', '15:00')).body).includes('A304'),
    false,
  );
  assert.equal(
    windowCodes((await windowQuery('15:00', '16:00')).body).includes('A308'),
    true,
  );
  assert.equal(
    windowCodes((await windowQuery('09:00', '10:00')).body).includes('A308'),
    true,
  );
  // Adjacent bookings leave the window between them free.
  assert.equal(
    windowCodes((await windowQuery('10:00', '11:00')).body).includes('A309'),
    true,
  );

  // Paging sees only rooms free across the window, so the conflicting A303 shifts no page.
  const windowPage = await windowQuery('12:00', '12:30', '&pageSize=2&page=2');
  assert.deepEqual(windowPage.body.pagination, {
    page: 2,
    pageSize: 2,
    totalItems: 5,
    totalPages: 3,
  });
  assert.deepEqual(windowCodes(windowPage.body), ['A304', 'A308']);

  // Persisted per-room rounding overrides the global value in the estimate.
  await db.systemSetting.upsert({
    where: { key: 'rooms.rounding_minutes' },
    create: { key: 'rooms.rounding_minutes', value: '30' },
    update: { value: '30' },
  });
  await db.systemSetting.upsert({
    where: { key: `rooms.${freeRoom.id}.rounding_minutes` },
    create: { key: `rooms.${freeRoom.id}.rounding_minutes`, value: '45' },
    update: { value: '45' },
  });
  const estimated = await windowQuery('10:30', '11:30');
  const estimatedRoom = (code: string) =>
    (estimated.body.items as AvailabilityRoom[]).find(
      (room) => room.code === code,
    );
  assert.deepEqual(estimatedRoom('A301')?.estimate, {
    amount: 75_000,
    billableMinutes: 90,
    roundingMinutes: 45,
    minimumDurationMinutes: 60,
    estimated: true,
  });
  assert.deepEqual(estimatedRoom('A302')?.estimate, {
    amount: 70_000,
    billableMinutes: 60,
    roundingMinutes: 30,
    minimumDurationMinutes: 60,
    estimated: true,
  });

  // Every room busy across the window leaves an empty page with a prompt to change filters.
  await Promise.all(
    [
      freeRoom,
      heldRoom,
      checkedInRoom,
      rentalRoom,
      releasedRoom,
      adjacentWindowRoom,
    ].map((room) => addBooking(room.id, 'HELD', '21:00:00', '21:30:00')),
  );
  const emptyWindow = await windowQuery('21:00', '21:30');
  assert.equal(emptyWindow.status, 200);
  assert.deepEqual(emptyWindow.body.items, []);
  assert.deepEqual(emptyWindow.body.pagination, {
    page: 1,
    pageSize: 10,
    totalItems: 0,
    totalPages: 0,
  });
  assert.match(emptyWindow.body.emptyMessage, /change/i);
  assert.deepEqual(emptyWindow.body.window, {
    startTime: '21:00',
    endTime: '21:30',
    startsAt: at('21:00').toISOString(),
    endsAt: at('21:30').toISOString(),
  });
});

test('study-room amenities filter combines with date, window, and guest count on isolated MySQL', async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);

  // Two days ahead keeps the requested day in the future whatever the wall clock says.
  const now = Date.now();
  const day = vietnamDate(new Date(now + 2 * MILLISECONDS_PER_DAY));
  const nextDay = vietnamDate(new Date(now + 3 * MILLISECONDS_PER_DAY));
  const at = (time: string) => new Date(`${day}T${time}+07:00`);

  // A 255-guest party isolates these rooms from earlier scenarios, and every filtered query also
  // requires amenities, which no earlier room has.
  const guestCount = 255;
  const addRoom = (code: string, amenities: string | null, capacity = 255) =>
    db.studyRoom.create({
      data: {
        code,
        name: `${code} Study`,
        capacity,
        hourlyRate: 50_000,
        minimumDurationMinutes: 60,
        status: 'ACTIVE',
        amenities,
      },
    });

  const fullMatch = await addRoom('M501', 'WiFi, Projector, Whiteboard');
  const partialMatch = await addRoom('M502', 'WiFi');
  const noAmenities = await addRoom('M503', null);
  const tooSmall = await addRoom('M504', 'WiFi', 254);
  const windowed = await addRoom('M505', 'WiFi');
  await db.roomBooking.create({
    data: {
      roomId: windowed.id,
      contactName: 'Window Guest',
      phone: '0900000505',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: at('09:00:00'),
      expectedCheckoutAt: at('10:00:00'),
      status: 'HELD',
    },
  });

  const base = await serve(createApp(), context);
  const getAvailability = async (query: string) => {
    const response = await fetch(
      `${base}/api/v1/public/rooms/availability?${query}`,
    );
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) : null };
  };
  const codes = (body: { items: { code: string }[] }) =>
    body.items.map((room) => room.code);
  const query = (extra: string) =>
    `date=${day}&guestCount=${guestCount}${extra}`;

  // Every term must match, case-insensitively. A partial match and a null-amenities room are excluded.
  const allTerms = await getAvailability(query('&amenities=wifi,PROJECTOR'));
  assert.equal(allTerms.status, 200);
  assert.deepEqual(codes(allTerms.body), [fullMatch.code]);

  const oneTerm = await getAvailability(query('&amenities=WiFi'));
  assert.equal(oneTerm.status, 200);
  assert.deepEqual(codes(oneTerm.body), [
    fullMatch.code,
    partialMatch.code,
    windowed.code,
  ]);

  // The guest-count filter still applies beside the amenities filter.
  assert.equal(codes(oneTerm.body).includes(tooSmall.code), false);

  // The window filter excludes the room held across it, and still pages only matching rooms.
  const windowedQuery = query('&amenities=wifi&startTime=09:00&endTime=10:00');
  const windowedResult = await getAvailability(windowedQuery);
  assert.equal(windowedResult.status, 200);
  assert.deepEqual(codes(windowedResult.body), [
    fullMatch.code,
    partialMatch.code,
  ]);
  assert.deepEqual(windowedResult.body.window, {
    startTime: '09:00',
    endTime: '10:00',
    startsAt: at('09:00').toISOString(),
    endsAt: at('10:00').toISOString(),
  });

  // The same amenities on the following day keep the room whose hold is on the requested day.
  const nextDayWindow = await getAvailability(
    `date=${nextDay}&guestCount=${guestCount}&amenities=wifi&startTime=09:00&endTime=10:00`,
  );
  assert.equal(nextDayWindow.status, 200);
  assert.deepEqual(codes(nextDayWindow.body), [
    fullMatch.code,
    partialMatch.code,
    windowed.code,
  ]);

  // A past date stays rejected when amenities are supplied.
  const past = await getAvailability('date=2020-01-01&guestCount=2&amenities=wifi');
  assert.equal(past.status, 400);
  assert.equal(past.body.error.code, 'INVALID_INPUT');

  // The page item carries the stored amenities, and a room without them reports null.
  const items: { code: string; amenities: string | null }[] = oneTerm.body.items;
  assert.equal(
    items.find((room) => room.code === fullMatch.code)?.amenities,
    'WiFi, Projector, Whiteboard',
  );
  assert.equal(
    items.find((room) => room.code === partialMatch.code)?.amenities,
    'WiFi',
  );
  const unfiltered = await getAvailability(query(''));
  assert.equal(
    (unfiltered.body.items as { code: string; amenities: string | null }[]).find(
      (room) => room.code === noAmenities.code,
    )?.amenities,
    null,
  );
  // No contact detail crosses the anonymous boundary even when amenities are filtered.
  assert.equal(JSON.stringify(allTerms.body).includes('0900000505'), false);
});

test('expired study-room holds release the room on read and write paths on isolated MySQL', async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);

  // Booking policy keys are global, so this scenario owns both of them.
  const policyKeys = [
    'bookings.cancellation_deadline_minutes',
    'bookings.hold_grace_minutes',
  ];
  const clearPolicy = () =>
    db.systemSetting.deleteMany({ where: { key: { in: policyKeys } } });
  // A leftover value from an interrupted run must not decide this scenario.
  await clearPolicy();

  const now = new Date();
  const minutesFromNow = (minutes: number) =>
    new Date(now.getTime() + minutes * MILLISECONDS_PER_MINUTE);
  const window = (startMinutes: number, endMinutes: number) => ({
    start: minutesFromNow(startMinutes),
    end: minutesFromNow(endMinutes),
  });
  const searchWindow = window(-120, 180);

  const addRoom = (code: string) =>
    db.studyRoom.create({
      data: {
        code,
        name: `${code} Hold`,
        capacity: 4,
        hourlyRate: 60_000,
        minimumDurationMinutes: 60,
        status: 'ACTIVE',
      },
    });
  // Every hold ends an hour after the reference instant, so only its start decides expiry.
  const addHold = (roomId: number, startMinutes: number) =>
    db.roomBooking.create({
      data: {
        roomId,
        contactName: 'Hold Guest',
        phone: '0900000601',
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: minutesFromNow(startMinutes),
        expectedCheckoutAt: minutesFromNow(60),
        status: 'HELD',
      },
    });

  const expiredRoom = await addRoom('H601');
  const activeRoom = await addRoom('H602');
  const boundaryRoom = await addRoom('H603');
  const expiredHold = await addHold(expiredRoom.id, -46);
  const activeHold = await addHold(activeRoom.id, -44);
  const boundaryHold = await addHold(boundaryRoom.id, -45);

  const availability = (roomId: number) =>
    transaction((tx) =>
      findRoomAvailability(tx, { interval: searchWindow, guestCount: 1, roomId, now }),
    );
  const conflict = (roomId: number, interval: { start: Date; end: Date }) =>
    transaction((tx) => hasRoomIntervalConflict(tx, roomId, interval, now));
  const unexpiredHolds = (roomId: number) =>
    transaction((tx) => listUnexpiredHeldBookings(tx, roomId, now));
  const activeCell = [
    'BOOKING',
    minutesFromNow(-44).toISOString(),
    minutesFromNow(60).toISOString(),
  ];

  // --- 1. The default 45-minute grace releases a hold that started 46 minutes ago ---
  assert.deepEqual(busyCells(await availability(expiredRoom.id)), []);
  assert.deepEqual(busyCells(await availability(activeRoom.id)), [activeCell]);
  // The grace elapses exactly at start plus 45 minutes.
  assert.deepEqual(busyCells(await availability(boundaryRoom.id)), []);
  // No sweep has run, so every stored status is still HELD.
  for (const hold of [expiredHold, activeHold, boundaryHold]) {
    const stored = await db.roomBooking.findUniqueOrThrow({ where: { id: hold.id } });
    assert.equal(stored.status, 'HELD');
  }

  // --- 2. The write-side interval conflict obeys the same predicate ---
  assert.equal(await conflict(expiredRoom.id, window(-60, 0)), false);
  assert.equal(await conflict(activeRoom.id, window(-60, 0)), true);
  assert.equal(await conflict(boundaryRoom.id, window(-60, 0)), false);
  // A hold inside its grace still blocks, while adjacent intervals stay allowed.
  assert.equal(await conflict(activeRoom.id, window(-180, -44)), false);
  assert.equal(await conflict(activeRoom.id, window(60, 120)), false);

  // --- 3. The maintenance unexpired-hold read drops the expired hold ---
  assert.deepEqual(await unexpiredHolds(expiredRoom.id), []);
  assert.deepEqual(
    (await unexpiredHolds(activeRoom.id)).map((booking) => booking.id),
    [activeHold.id],
  );
  assert.deepEqual(await unexpiredHolds(boundaryRoom.id), []);

  // --- 4. A configured hold grace drives every read ---
  await db.systemSetting.upsert({
    where: { key: 'bookings.hold_grace_minutes' },
    create: { key: 'bookings.hold_grace_minutes', value: '120' },
    update: { value: '120' },
  });
  assert.deepEqual(busyCells(await availability(expiredRoom.id)), [
    [
      'BOOKING',
      minutesFromNow(-46).toISOString(),
      minutesFromNow(60).toISOString(),
    ],
  ]);
  assert.equal(await conflict(expiredRoom.id, window(-60, 0)), true);
  assert.equal(await conflict(boundaryRoom.id, window(-60, 0)), true);
  assert.deepEqual(
    (await unexpiredHolds(expiredRoom.id)).map((booking) => booking.id),
    [expiredHold.id],
  );

  // --- 5. An invalid stored policy value fails with a stable, documented code ---
  await db.systemSetting.update({
    where: { key: 'bookings.hold_grace_minutes' },
    data: { value: 'soon' },
  });
  const invalidPolicy = (error: unknown) =>
    error instanceof ApiError &&
    error.status === 500 &&
    error.code === 'BOOKING_POLICY_INVALID';
  await assert.rejects(() => availability(expiredRoom.id), invalidPolicy);
  await assert.rejects(() => unexpiredHolds(expiredRoom.id), invalidPolicy);
  await clearPolicy();

  // The cancellation deadline is parsed by the same helper, so its stored value is validated too.
  await db.systemSetting.create({
    data: { key: 'bookings.cancellation_deadline_minutes', value: '6h' },
  });
  await assert.rejects(() => availability(activeRoom.id), invalidPolicy);
  await clearPolicy();

  // Removing the invalid values restores the default grace.
  assert.deepEqual(busyCells(await availability(activeRoom.id)), [activeCell]);
  assert.deepEqual(await unexpiredHolds(expiredRoom.id), []);
});

