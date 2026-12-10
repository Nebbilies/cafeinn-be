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

async function login(base: string, username: string, password: string) {
  const response = await fetch(`${base}/api/v1/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ identifier: username, password }),
  });
  assert.equal(response.status, 200);
  const setCookie = response.headers.get('set-cookie');
  assert.ok(setCookie);
  const pair = setCookie.split(';')[0] ?? '';
  const token = pair.replace(/^cafeinn_session=/, '');
  return { cookie: pair, token };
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

  // --- 1. Directory create, duplicate check, list, detail, permissions ---
  const staffCreate = await fetch(`${base}/api/v1/rooms`, {
    method: 'POST',
    headers: { cookie: staffSession.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'r101',
      name: 'Quiet Pod',
      capacity: 4,
      hourlyRate: 60_000,
      minimumDurationMinutes: 60,
    }),
  });
  assert.equal(staffCreate.status, 403);

  const createA = await fetch(`${base}/api/v1/rooms`, {
    method: 'POST',
    headers: { cookie: adminSession.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      code: ' r101 ',
      name: 'Alpha Study',
      capacity: 4,
      hourlyRate: 60_000,
      minimumDurationMinutes: 60,
    }),
  });
  assert.equal(createA.status, 201);
  const roomA = await createA.json();
  assert.equal(roomA.code, 'R101');
  assert.equal(roomA.status, 'ACTIVE');
  assert.equal('deletedAt' in roomA, false);

  const duplicateA = await fetch(`${base}/api/v1/rooms`, {
    method: 'POST',
    headers: { cookie: adminSession.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'R101',
      name: 'Duplicate',
      capacity: 4,
      hourlyRate: 60_000,
      minimumDurationMinutes: 60,
    }),
  });
  assert.equal(duplicateA.status, 409);
  assert.equal((await duplicateA.json()).error.code, 'ROOM_CODE_EXISTS');

  const createB = await fetch(`${base}/api/v1/rooms`, {
    method: 'POST',
    headers: { cookie: adminSession.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'R102',
      name: 'Beta Large',
      capacity: 8,
      hourlyRate: 120_000,
      minimumDurationMinutes: 30,
    }),
  });
  assert.equal(createB.status, 201);
  const roomB = await createB.json();

  const createC = await fetch(`${base}/api/v1/rooms`, {
    method: 'POST',
    headers: { cookie: adminSession.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'R103',
      name: 'Gamma Maint',
      capacity: 6,
      hourlyRate: 90_000,
      minimumDurationMinutes: 30,
      status: 'MAINTENANCE',
    }),
  });
  assert.equal(createC.status, 201);
  const roomC = await createC.json();

  // Any authenticated staff member can list and read detail
  const listRes = await fetch(
    `${base}/api/v1/rooms?status=ACTIVE&sort=hourlyRate.desc`,
    { headers: { cookie: staffSession.cookie } },
  );
  assert.equal(listRes.status, 200);
  const listBody = await listRes.json();
  assert.equal(listBody.pagination.totalItems, 2);
  assert.deepEqual(
    listBody.items.map((item: { code: string }) => item.code),
    ['R102', 'R101'],
  );

  const pastPage = await fetch(`${base}/api/v1/rooms?page=5&pageSize=10`, {
    headers: { cookie: staffSession.cookie },
  });
  assert.equal(pastPage.status, 200);
  const pastBody = await pastPage.json();
  assert.deepEqual(pastBody.items, []);
  assert.equal(pastBody.pagination.totalItems, 3);

  const detailRes = await fetch(`${base}/api/v1/rooms/${roomA.id}`, {
    headers: { cookie: staffSession.cookie },
  });
  assert.equal(detailRes.status, 200);
  assert.equal((await detailRes.json()).code, 'R101');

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

  const patchA = await fetch(`${base}/api/v1/rooms/${roomA.id}`, {
    method: 'PATCH',
    headers: { cookie: adminSession.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({ hourlyRate: 75_000, name: 'Alpha Repriced' }),
  });
  assert.equal(patchA.status, 200);
  assert.equal((await patchA.json()).hourlyRate, 75_000);

  const histAfter = await db.roomRental.findUniqueOrThrow({
    where: { id: histRental.id },
  });
  assert.equal(histAfter.hourlyRate, 60_000);
  assert.equal(histAfter.roundingMinutes, 10);

  // Invalid stored rounding setting fails with 500 ROOM_POLICY_INVALID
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

  // --- 3. Bookings maintenance seam direct persistence checks ---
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
    const overlapping = await listOverlappingHeldBookings(
      tx,
      roomA.id,
      winStart,
      winEnd,
    );
    assert.deepEqual(
      overlapping.map((b) => b.id),
      [bookingBoundaryStart.id, bookingMiddle.id],
    );
    await lockBookings(tx, [bookingMiddle.id, bookingBoundaryStart.id]);
  });

  // --- 4. Maintenance preview, active rental blocker, enter & exit maintenance ---
  const impactForbidden = await fetch(
    `${base}/api/v1/rooms/${roomA.id}/maintenance-impact?windowStart=${winStart.toISOString()}&windowEnd=${winEnd.toISOString()}`,
    { headers: { cookie: staffSession.cookie } },
  );
  assert.equal(impactForbidden.status, 403);

  const impactRes = await fetch(
    `${base}/api/v1/rooms/${roomA.id}/maintenance-impact?windowStart=${winStart.toISOString()}&windowEnd=${winEnd.toISOString()}`,
    { headers: { cookie: adminSession.cookie } },
  );
  assert.equal(impactRes.status, 200);
  const impactBody = await impactRes.json();
  assert.equal(impactBody.bookings.length, 2);
  assert.equal('phone' in impactBody.bookings[0], false);
  assert.equal('email' in impactBody.bookings[0], false);
  assert.equal(impactBody.rentals.length, 0);

  // Stale plan (missing one affected booking) -> 409 ROOM_MAINTENANCE_PLAN_CHANGED
  const staleEnter = await fetch(
    `${base}/api/v1/rooms/${roomA.id}/enter-maintenance`,
    {
      method: 'POST',
      headers: { cookie: adminSession.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        windowStart: winStart.toISOString(),
        windowEnd: winEnd.toISOString(),
        resolutions: [
          {
            bookingId: bookingBoundaryStart.id,
            action: 'CANCEL',
            reason: 'Only one',
          },
        ],
      }),
    },
  );
  assert.equal(staleEnter.status, 409);
  assert.equal((await staleEnter.json()).error.code, 'ROOM_MAINTENANCE_PLAN_CHANGED');

  // Target room in MAINTENANCE -> 422 ROOM_UNAVAILABLE and rolls back
  const maintTarget = await fetch(
    `${base}/api/v1/rooms/${roomA.id}/enter-maintenance`,
    {
      method: 'POST',
      headers: { cookie: adminSession.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        windowStart: winStart.toISOString(),
        windowEnd: winEnd.toISOString(),
        resolutions: [
          {
            bookingId: bookingBoundaryStart.id,
            action: 'TRANSFER',
            targetRoomId: roomC.id,
          },
          {
            bookingId: bookingMiddle.id,
            action: 'CANCEL',
            reason: 'AC servicing',
          },
        ],
      }),
    },
  );
  assert.equal(maintTarget.status, 422);
  assert.equal((await maintTarget.json()).error.code, 'ROOM_UNAVAILABLE');

  // Active rental blocks enter-maintenance with 409 ROOM_IN_USE
  const activeRental = await db.roomRental.create({
    data: {
      roomId: roomA.id,
      contactName: 'Active Walkin',
      phone: '0900000099',
      guestCount: 2,
      checkedInAt: new Date('2026-12-25T09:00:00.000Z'),
      expectedCheckoutAt: new Date('2026-12-25T11:00:00.000Z'),
      hourlyRate: 75_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
    },
  });
  const inUseEnter = await fetch(
    `${base}/api/v1/rooms/${roomA.id}/enter-maintenance`,
    {
      method: 'POST',
      headers: { cookie: adminSession.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        windowStart: winStart.toISOString(),
        windowEnd: winEnd.toISOString(),
        resolutions: [
          {
            bookingId: bookingBoundaryStart.id,
            action: 'TRANSFER',
            targetRoomId: roomB.id,
          },
          {
            bookingId: bookingMiddle.id,
            action: 'CANCEL',
            reason: 'AC servicing',
          },
        ],
      }),
    },
  );
  assert.equal(inUseEnter.status, 409);
  assert.equal((await inUseEnter.json()).error.code, 'ROOM_IN_USE');

  // Checkout active rental with paid order so roomA can enter maintenance
  await db.roomRental.update({
    where: { id: activeRental.id },
    data: {
      checkedOutAt: new Date('2026-12-25T09:30:00.000Z'),
      roomChargeOrderId: paidOrder.id,
      amount: 75_000,
    },
  });

  // Enter maintenance via service with failing mail sender: commit stands and does not throw
  await enterMaintenance(
    adminSession.token,
    roomA.id,
    {
      windowStart: winStart.toISOString(),
      windowEnd: winEnd.toISOString(),
      resolutions: [
        {
          bookingId: bookingBoundaryStart.id,
          action: 'TRANSFER',
          targetRoomId: roomB.id,
        },
        {
          bookingId: bookingMiddle.id,
          action: 'CANCEL',
          reason: 'AC servicing',
        },
      ],
    },
    async () => {
      throw new Error('Simulated SMTP outage');
    },
  );

  const roomAAfter = await db.studyRoom.findUniqueOrThrow({
    where: { id: roomA.id },
  });
  assert.equal(roomAAfter.status, 'MAINTENANCE');
  const transferred = await db.roomBooking.findUniqueOrThrow({
    where: { id: bookingBoundaryStart.id },
  });
  assert.equal(transferred.roomId, roomB.id);
  assert.equal(transferred.contactName, 'Boundary Start');
  const cancelled = await db.roomBooking.findUniqueOrThrow({
    where: { id: bookingMiddle.id },
  });
  assert.equal(cancelled.status, 'CANCELLED');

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

  // Re-entering maintenance -> 409 ROOM_ALREADY_IN_MAINTENANCE
  const repeatEnter = await fetch(
    `${base}/api/v1/rooms/${roomA.id}/enter-maintenance`,
    {
      method: 'POST',
      headers: { cookie: adminSession.cookie, 'content-type': 'application/json' },
      body: JSON.stringify({
        windowStart: winStart.toISOString(),
        windowEnd: winEnd.toISOString(),
        resolutions: [],
      }),
    },
  );
  assert.equal(repeatEnter.status, 409);
  assert.equal(
    (await repeatEnter.json()).error.code,
    'ROOM_ALREADY_IN_MAINTENANCE',
  );

  // Exit maintenance -> 204, re-exit -> 409 ROOM_NOT_IN_MAINTENANCE
  const exitRes = await fetch(
    `${base}/api/v1/rooms/${roomA.id}/exit-maintenance`,
    { method: 'POST', headers: { cookie: adminSession.cookie } },
  );
  assert.equal(exitRes.status, 204);
  const exitAgain = await fetch(
    `${base}/api/v1/rooms/${roomA.id}/exit-maintenance`,
    { method: 'POST', headers: { cookie: adminSession.cookie } },
  );
  assert.equal(exitAgain.status, 409);
  assert.equal((await exitAgain.json()).error.code, 'ROOM_NOT_IN_MAINTENANCE');

  // --- 5. Soft delete guards and code reservation ---
  // roomA still has the future disjoint HELD booking -> 409 ROOM_HAS_FUTURE_BOOKING
  const delBlocked = await fetch(`${base}/api/v1/rooms/${roomA.id}`, {
    method: 'DELETE',
    headers: { cookie: adminSession.cookie },
  });
  assert.equal(delBlocked.status, 409);
  assert.equal((await delBlocked.json()).error.code, 'ROOM_HAS_FUTURE_BOOKING');

  // roomC has no live obligations -> 204 soft delete, hidden from reads, code reserved
  const delC = await fetch(`${base}/api/v1/rooms/${roomC.id}`, {
    method: 'DELETE',
    headers: { cookie: adminSession.cookie },
  });
  assert.equal(delC.status, 204);

  const detailDeleted = await fetch(`${base}/api/v1/rooms/${roomC.id}`, {
    headers: { cookie: adminSession.cookie },
  });
  assert.equal(detailDeleted.status, 404);
  assert.equal((await detailDeleted.json()).error.code, 'ROOM_NOT_FOUND');

  const reuseDeletedCode = await fetch(`${base}/api/v1/rooms`, {
    method: 'POST',
    headers: { cookie: adminSession.cookie, 'content-type': 'application/json' },
    body: JSON.stringify({
      code: 'R103',
      name: 'Reused Code',
      capacity: 4,
      hourlyRate: 50_000,
      minimumDurationMinutes: 30,
    }),
  });
  assert.equal(reuseDeletedCode.status, 409);
  assert.equal((await reuseDeletedCode.json()).error.code, 'ROOM_CODE_EXISTS');

  // Verify audit trail entries exist for room and booking actions
  const audits = await db.auditLog.findMany({
    where: { entityType: { in: ['study_rooms', 'room_bookings'] } },
  });
  const actions = new Set(audits.map((row) => row.action));
  assert.ok(actions.has('RECORD_CREATED'));
  assert.ok(actions.has('RECORD_UPDATED'));
  assert.ok(actions.has('RECORD_SOFT_DELETED'));
  assert.ok(actions.has('BOOKING_CANCELLED'));
});
