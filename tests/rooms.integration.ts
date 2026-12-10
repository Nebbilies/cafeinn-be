import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { ApiError } from '../src/common/api-error.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import { transaction } from '../src/database/transaction.ts';
import { hashPassword } from '../src/modules/auth/auth-password.ts';
import {
  cancelHeldBookingForMaintenance,
  listOverlappingHeldBookings,
  lockBookings,
  transferHeldBookingForMaintenance,
} from '../src/modules/bookings/bookings.public.ts';
import {
  assertRoomCapacity,
  assertRoomServiceable,
  lockRoomContext,
  lockRooms,
  readEffectiveRoomPricing,
} from '../src/modules/rooms/rooms.public.ts';
import { enterMaintenance } from '../src/modules/rooms/rooms.service.ts';
import { serve } from './support/http-fixture.ts';
import { roomsTestDatabaseUrl } from './support/rooms-test-database.ts';

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const target = roomsTestDatabaseUrl(process.env.ROOMS_TEST_DATABASE_URL);
process.env.DATABASE_URL = target;

async function requestJson(
  base: string,
  method: string,
  path: string,
  cookie?: string,
  body?: unknown,
) {
  const headers: Record<string, string> = {};
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await response.text();
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
    headers: response.headers,
  };
}

async function login(base: string, identifier: string, password: string) {
  const res = await requestJson(base, 'POST', '/api/v1/auth/login', undefined, {
    identifier,
    password,
  });
  assert.equal(res.status, 200);
  const setCookie = res.headers.get('set-cookie');
  assert.ok(setCookie);
  const cookie = setCookie.split(';')[0] ?? '';
  return { cookie, token: cookie.replace(/^cafeinn_session=/, '') };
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

  const base = await serve(createApp(), context);
  const adminSession = await login(base, 'rooms-admin', password);
  const staffSession = await login(base, 'rooms-staff', password);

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

  const [race1, race2] = await Promise.all([
    requestJson(base, 'POST', '/api/v1/rooms', adminSession.cookie, {
      code: ' r101 ',
      name: 'Alpha Study',
      capacity: 4,
      hourlyRate: 60_000,
      minimumDurationMinutes: 60,
    }),
    requestJson(base, 'POST', '/api/v1/rooms', adminSession.cookie, {
      code: 'R101',
      name: 'Alpha Race',
      capacity: 4,
      hourlyRate: 60_000,
      minimumDurationMinutes: 60,
    }),
  ]);
  const raceStatuses = [race1.status, race2.status].sort((a, b) => a - b);
  assert.deepEqual(raceStatuses, [201, 409]);
  const roomA = race1.status === 201 ? race1.body : race2.body;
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
    },
  );
  assert.equal(createB.status, 201);
  const roomB = createB.body;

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
    { hourlyRate: 75_000, name: 'Alpha Repriced' },
  );
  assert.equal(patchA.status, 200);
  assert.equal(patchA.body.hourlyRate, 75_000);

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

  // --- 3. Bookings maintenance seam & preview (both boundaries, rentals, ordering, empty) ---
  const winStart = new Date('2026-12-25T10:00:00.000Z');
  const winEnd = new Date('2026-12-25T14:00:00.000Z');

  const bookingBoundaryStart = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Boundary Start',
      phone: '0900000010',
      email: 'alice@example.test',
      channel: 'ONLINE',
      guestCount: 3,
      expectedCheckinAt: new Date('2026-12-25T08:00:00.000Z'),
      expectedCheckoutAt: winStart,
      status: 'HELD',
    },
  });
  const bookingMiddle = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Middle Guest',
      phone: '0900000011',
      email: 'bob@example.test',
      channel: 'STAFF_ASSISTED',
      guestCount: 4,
      expectedCheckinAt: new Date('2026-12-25T11:00:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-25T13:00:00.000Z'),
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
      expectedCheckoutAt: new Date('2026-12-25T16:00:00.000Z'),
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
      expectedCheckinAt: new Date('2026-12-25T11:00:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-25T12:00:00.000Z'),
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
      expectedCheckinAt: new Date('2026-12-25T11:00:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-25T12:00:00.000Z'),
      status: 'NO_SHOW',
    },
  });
  await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Disjoint Later',
      phone: '0900000012',
      email: 'carol@example.test',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: new Date('2026-12-25T14:01:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-25T16:00:00.000Z'),
      status: 'HELD',
    },
  });

  await transaction(async (tx) => {
    const overlapping = await listOverlappingHeldBookings(tx, roomA.id, {
      start: winStart,
      end: winEnd,
    });
    assert.deepEqual(
      overlapping.map((b) => b.id),
      [bookingBoundaryStart.id, bookingMiddle.id, bookingBoundaryEnd.id],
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
    `/api/v1/rooms/${roomSmall.id}/maintenance-impact?windowStart=${winStart.toISOString()}&windowEnd=${winEnd.toISOString()}`,
    adminSession.cookie,
  );
  assert.equal(emptyImpact.status, 200);
  assert.deepEqual(emptyImpact.body.bookings, []);
  assert.deepEqual(emptyImpact.body.rentals, []);

  // Preview requires rooms.manage
  const impactForbidden = await requestJson(
    base,
    'GET',
    `/api/v1/rooms/${roomA.id}/maintenance-impact?windowStart=${winStart.toISOString()}&windowEnd=${winEnd.toISOString()}`,
    staffSession.cookie,
  );
  assert.equal(impactForbidden.status, 403);

  // Add one active walk-in rental and one active booking-linked rental to test preview effective contact & ordering
  const linkedBooking = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Linked Rental Guest',
      phone: '0900000098',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: new Date('2026-12-25T09:00:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-25T11:00:00.000Z'),
      status: 'CHECKED_IN',
    },
  });
  const activeLinkedRental = await db.roomRental.create({
    data: {
      roomId: roomA.id,
      roomBookingId: linkedBooking.id,
      guestCount: 2,
      checkedInAt: new Date('2026-12-25T09:00:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-25T11:00:00.000Z'),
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
      checkedInAt: new Date('2026-12-25T09:30:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-25T11:30:00.000Z'),
      hourlyRate: 75_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
    },
  });

  const impactRes = await requestJson(
    base,
    'GET',
    `/api/v1/rooms/${roomA.id}/maintenance-impact?windowStart=${winStart.toISOString()}&windowEnd=${winEnd.toISOString()}`,
    adminSession.cookie,
  );
  assert.equal(impactRes.status, 200);
  assert.equal(impactRes.body.bookings.length, 3);
  assert.equal('phone' in impactRes.body.bookings[0], false);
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
    {
      windowStart: winStart.toISOString(),
      windowEnd: winEnd.toISOString(),
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'CANCEL', reason: 'test' },
        { bookingId: bookingMiddle.id, action: 'CANCEL', reason: 'test' },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'test' },
      ],
    },
  );
  assert.equal(inUseEnter.status, 409);
  assert.equal(inUseEnter.body.error.code, 'ROOM_IN_USE');

  // Checkout both active rentals so roomA is no longer in use by rentals
  await db.roomRental.updateMany({
    where: { id: { in: [activeLinkedRental.id, activeWalkinRental.id] } },
    data: {
      checkedOutAt: new Date('2026-12-25T09:45:00.000Z'),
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
      expectedCheckinAt: new Date('2026-12-25T11:30:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-25T12:30:00.000Z'),
      status: 'CHECKED_IN',
    },
  });
  const unclosedInUse = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    {
      windowStart: winStart.toISOString(),
      windowEnd: winEnd.toISOString(),
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'CANCEL', reason: 'test' },
        { bookingId: bookingMiddle.id, action: 'CANCEL', reason: 'test' },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'test' },
      ],
    },
  );
  assert.equal(unclosedInUse.status, 409);
  assert.equal(unclosedInUse.body.error.code, 'ROOM_IN_USE');
  await db.roomBooking.update({
    where: { id: unclosedCheckedIn.id },
    data: { status: 'CANCELLED' },
  });

  // --- 4. Enter maintenance validation, conflicts, rollback, and checked-out regression ---
  // Stale plan -> 409 ROOM_MAINTENANCE_PLAN_CHANGED
  const staleEnter = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    {
      windowStart: winStart.toISOString(),
      windowEnd: winEnd.toISOString(),
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'CANCEL', reason: 'Only one' },
      ],
    },
  );
  assert.equal(staleEnter.status, 409);
  assert.equal(staleEnter.body.error.code, 'ROOM_MAINTENANCE_PLAN_CHANGED');

  // Target capacity exceeded -> 409 ROOM_CAPACITY_EXCEEDED and rolls back earlier resolution
  const capExceeded = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    {
      windowStart: winStart.toISOString(),
      windowEnd: winEnd.toISOString(),
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'CANCEL', reason: 'Rolled back' },
        { bookingId: bookingMiddle.id, action: 'TRANSFER', targetRoomId: roomSmall.id },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'Rolled back' },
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
      windowStart: winStart.toISOString(),
      windowEnd: winEnd.toISOString(),
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'TRANSFER', targetRoomId: roomC.id },
        { bookingId: bookingMiddle.id, action: 'CANCEL', reason: 'AC servicing' },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'AC servicing' },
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
      expectedCheckinAt: new Date('2026-12-25T12:00:00.000Z'),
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
      windowStart: winStart.toISOString(),
      windowEnd: winEnd.toISOString(),
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'TRANSFER', targetRoomId: roomB.id },
        { bookingId: bookingMiddle.id, action: 'TRANSFER', targetRoomId: roomB.id },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'test' },
      ],
    },
  );
  assert.equal(slotTaken.status, 409);
  assert.equal(slotTaken.body.error.code, 'BOOKING_SLOT_TAKEN');
  await db.roomBooking.update({
    where: { id: roomBOccupier.id },
    data: { status: 'CANCELLED' },
  });

  // In-batch transfer conflict: two overlapping bookings transferred to roomB -> 409 BOOKING_SLOT_TAKEN
  const overlapHelper = await db.roomBooking.create({
    data: {
      roomId: roomA.id,
      contactName: 'Overlap Batch Guest',
      phone: '0900000051',
      channel: 'ONLINE',
      guestCount: 2,
      expectedCheckinAt: new Date('2026-12-25T12:00:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-25T13:30:00.000Z'),
      status: 'HELD',
    },
  });
  const inBatchConflict = await requestJson(
    base,
    'POST',
    `/api/v1/rooms/${roomA.id}/enter-maintenance`,
    adminSession.cookie,
    {
      windowStart: winStart.toISOString(),
      windowEnd: winEnd.toISOString(),
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'CANCEL', reason: 'test' },
        { bookingId: bookingMiddle.id, action: 'TRANSFER', targetRoomId: roomB.id },
        { bookingId: overlapHelper.id, action: 'TRANSFER', targetRoomId: roomB.id },
        { bookingId: bookingBoundaryEnd.id, action: 'CANCEL', reason: 'test' },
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
      expectedCheckinAt: new Date('2026-12-25T12:00:00.000Z'),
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
      expectedCheckinAt: new Date('2026-12-25T08:00:00.000Z'),
      expectedCheckoutAt: winStart,
      status: 'CHECKED_IN',
    },
  });
  await db.roomRental.create({
    data: {
      roomId: roomB.id,
      roomBookingId: checkedOutTargetBooking.id,
      guestCount: 2,
      checkedInAt: new Date('2026-12-25T08:00:00.000Z'),
      checkedOutAt: new Date('2026-12-25T08:30:00.000Z'),
      expectedCheckoutAt: winStart,
      roomChargeOrderId: paidOrder.id,
      hourlyRate: 120_000,
      minimumDurationMinutes: 30,
      roundingMinutes: 15,
      amount: 60_000,
    },
  });

  // Enter maintenance with failing mail sender: commit stands and does not throw
  await enterMaintenance(
    adminSession.token,
    roomA.id,
    {
      windowStart: winStart.toISOString(),
      windowEnd: winEnd.toISOString(),
      resolutions: [
        { bookingId: bookingBoundaryStart.id, action: 'TRANSFER', targetRoomId: roomB.id },
        { bookingId: bookingMiddle.id, action: 'CANCEL', reason: 'AC servicing' },
        { bookingId: bookingBoundaryEnd.id, action: 'TRANSFER', targetRoomId: roomB.id },
      ],
    },
    () => Promise.reject(new Error('Simulated SMTP outage')),
  );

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

  // Concurrent enter-maintenance contention on roomSmall: 1 succeeds (204), 1 conflicts (409 ROOM_ALREADY_IN_MAINTENANCE)
  const [maintRace1, maintRace2] = await Promise.all([
    requestJson(
      base,
      'POST',
      `/api/v1/rooms/${roomSmall.id}/enter-maintenance`,
      adminSession.cookie,
      {
        windowStart: winStart.toISOString(),
        windowEnd: winEnd.toISOString(),
        resolutions: [],
      },
    ),
    requestJson(
      base,
      'POST',
      `/api/v1/rooms/${roomSmall.id}/enter-maintenance`,
      adminSession.cookie,
      {
        windowStart: winStart.toISOString(),
        windowEnd: winEnd.toISOString(),
        resolutions: [],
      },
    ),
  ]);
  assert.deepEqual(
    [maintRace1.status, maintRace2.status].sort((a, b) => a - b),
    [204, 409],
  );
  const maintConflict = maintRace1.status === 409 ? maintRace1.body : maintRace2.body;
  assert.equal(maintConflict.error.code, 'ROOM_ALREADY_IN_MAINTENANCE');

  // --- 5. Soft delete guards (future booking, active rental, outstanding charges, historical allowed) ---
  // roomA has future disjoint HELD booking -> 409 ROOM_HAS_FUTURE_BOOKING
  const delFuture = await requestJson(
    base,
    'DELETE',
    `/api/v1/rooms/${roomA.id}`,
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

  // Settle rental + add historical cancelled & no-show bookings -> soft delete succeeds (204)
  await db.roomRental.update({
    where: { id: roomCRental.id },
    data: { roomChargeOrderId: paidOrder.id },
  });
  await db.roomBooking.createMany({
    data: [
      {
        roomId: roomC.id,
        contactName: 'Hist Cancelled',
        phone: '0900000078',
        channel: 'ONLINE',
        guestCount: 2,
        expectedCheckinAt: new Date('2026-12-01T10:00:00.000Z'),
        expectedCheckoutAt: new Date('2026-12-01T11:00:00.000Z'),
        status: 'CANCELLED',
      },
      {
        roomId: roomC.id,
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

  const delC = await requestJson(
    base,
    'DELETE',
    `/api/v1/rooms/${roomC.id}`,
    adminSession.cookie,
  );
  assert.equal(delC.status, 204);

  // Soft-deleted room is excluded from list, detail, and public seam, and its code stays reserved
  const listAfterDelete = await requestJson(
    base,
    'GET',
    '/api/v1/rooms?search=R103',
    staffSession.cookie,
  );
  assert.equal(listAfterDelete.status, 200);
  assert.deepEqual(listAfterDelete.body.items, []);

  const detailDeleted = await requestJson(
    base,
    'GET',
    `/api/v1/rooms/${roomC.id}`,
    adminSession.cookie,
  );
  assert.equal(detailDeleted.status, 404);
  assert.equal(detailDeleted.body.error.code, 'ROOM_NOT_FOUND');

  await assert.rejects(
    () => transaction((tx) => lockRoomContext(tx, roomC.id)),
    (err) => err instanceof ApiError && err.code === 'ROOM_NOT_FOUND',
  );
  await assert.rejects(
    () => transaction((tx) => readEffectiveRoomPricing(tx, roomC.id)),
    (err) => err instanceof ApiError && err.code === 'ROOM_NOT_FOUND',
  );

  const reuseDeletedCode = await requestJson(
    base,
    'POST',
    '/api/v1/rooms',
    adminSession.cookie,
    {
      code: 'R103',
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

  const enterAudit = audits.find(
    (row) =>
      row.action === 'RECORD_UPDATED' &&
      row.entityType === 'study_rooms' &&
      (row.details as { windowStart?: string } | null)?.windowStart ===
        winStart.toISOString(),
  );
  assert.ok(enterAudit);
  assert.equal(enterAudit.employeeId, admin.id);
  assert.deepEqual(enterAudit.entityKey, { id: roomA.id });
  assert.deepEqual(enterAudit.details, {
    before: { status: 'ACTIVE' },
    after: { status: 'MAINTENANCE' },
    windowStart: winStart.toISOString(),
    windowEnd: winEnd.toISOString(),
  });

  const softDeleteAudit = audits.find(
    (row) => row.action === 'RECORD_SOFT_DELETED' && row.entityType === 'study_rooms',
  );
  assert.ok(softDeleteAudit);
  assert.equal(softDeleteAudit.employeeId, admin.id);
  assert.deepEqual(softDeleteAudit.entityKey, { id: roomC.id });
  const delDetails = softDeleteAudit.details as {
    before: { deleted_at: string | null };
    after: { status: string; deleted_at: string };
  };
  assert.equal(delDetails.before.deleted_at, null);
  assert.equal(delDetails.after.status, 'MAINTENANCE');
  assert.ok(typeof delDetails.after.deleted_at === 'string');
});
