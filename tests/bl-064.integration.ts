import assert from 'node:assert/strict';
import test from 'node:test';
import { createApp } from '../src/app.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import type { Prisma } from '../src/generated/prisma/client.ts';
import { findAuditPage } from '../src/modules/audit-logs/audit-logs.repository.ts';
import { auditListQuery } from '../src/modules/audit-logs/audit-logs.schema.ts';
import { hashPassword } from '../src/modules/auth/auth-password.ts';
import { findCollectionMovements, findItemMovementEvidence, findMovementPage } from '../src/modules/collection-refunds/collection-refunds.repository.ts';
import { collectionReportQuery } from '../src/modules/collection-refunds/collection-refunds.schema.ts';
import { serve } from './support/http-fixture.ts';

function testDatabaseUrl() {
  const configured = process.env.BL064_TEST_DATABASE_URL;
  try {
    if (!configured) throw new Error();
    const url = new URL(configured);
    if (url.protocol !== 'mysql:' || !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)
      || !/^\/cafeinn_bl064_test_[a-z0-9_]+$/.test(url.pathname) || url.search || url.hash) throw new Error();
    return configured;
  } catch {
    throw new Error('BL064_TEST_DATABASE_URL must select an isolated migrated local BL-064 test database.');
  }
}

const db = getPrisma(testDatabaseUrl());
const period = { from: '2026-12-04T17:00:00Z', to: '2026-12-06T17:00:00Z' };
const first = new Date('2026-12-05T16:59:59.999Z');
const second = new Date('2026-12-05T17:00:00Z');
const prior = new Date('2026-12-04T15:00:00Z');
const periodEnd = new Date(period.to);
const lateRecorded = new Date('2026-12-07T10:00:00Z');
const password = 'test-Bl064-Password';

async function addEmployee(username: string, roleId: number, passwordHash: string) {
  return db.employee.create({ data: {
    username, email: `${username}@example.test`, fullName: username, passwordHash, status: 'ACTIVE',
    employeeRoles: { create: { roleId } },
  } });
}

async function payment(
  shiftId: number, method: 'CASH' | 'BANK_TRANSFER', amount: number, createdAt: Date,
  allocations: Prisma.PaymentAllocationUncheckedCreateWithoutTransactionInput[],
  outcome?: { time: Date; details: Prisma.InputJsonObject },
) {
  return db.$transaction(async (tx) => {
    const transaction = await tx.paymentTransaction.create({ data: {
      kind: 'COLLECTION', status: 'SUCCEEDED', method, amount, createdAt, receivedInShiftId: shiftId,
      cashTendered: method === 'CASH' ? amount : null, paymentAllocations: { create: allocations },
    }, include: { paymentAllocations: true } });
    if (outcome) await tx.auditLog.create({ data: {
      action: 'PAYMENT_CONFIRMED', entityType: 'PaymentTransaction', entityKey: { id: transaction.id },
      createdAt: outcome.time, details: outcome.details,
    } });
    return transaction;
  });
}

async function fixtures(employeeId: number) {
  const firstShift = await db.cashierShift.create({ data: {
    employeeId, openedAt: prior, closedAt: first, countedCash: 80_000,
  } });
  const secondShift = await db.cashierShift.create({ data: { employeeId, openedAt: second, previousShiftId: firstShift.id } });
  const area = await db.serviceArea.create({ data: { name: 'Reporting test stage', kind: 'ACOUSTIC', status: 'ACTIVE' } });
  const createdInShiftId = firstShift.id;
  const order = await db.order.create({ data: { createdInShiftId, serviceType: 'TAKEAWAY', status: 'PAID', totalAmount: 120_000 } });
  const partial = await db.order.create({ data: { createdInShiftId, serviceType: 'TAKEAWAY', status: 'OPEN', totalAmount: 20_000 } });
  const older = await db.order.create({ data: { createdInShiftId, serviceType: 'TAKEAWAY', status: 'PAID', totalAmount: 20_000 } });
  const menuItem = await db.menuItem.create({ data: {
    name: 'Test coffee', unitPrice: 20_000, status: 'AVAILABLE', category: { create: { name: 'Test drinks' } },
  } });
  const item = await db.orderItem.create({ data: { orderId: order.id, menuItemId: menuItem.id, quantity: 3, unitPrice: 20_000 } });
  const oldItem = await db.orderItem.create({ data: { orderId: older.id, menuItemId: menuItem.id, quantity: 1, unitPrice: 20_000 } });
  const program = await db.program.create({ data: {
    areaId: area.id, name: 'Reporting test event', kind: 'SPECIAL', startsAt: prior, endsAt: periodEnd, status: 'DRAFT',
    specialEvent: { create: { capacityLimit: 10, surchargePerPerson: 20_000, registrationDeadline: prior, cancellationDeadline: prior, holdMinutes: 30 } },
  } });
  const attendance = await db.eventAttendance.create({ data: { specialEventId: program.id, contactName: 'Test guest', phone: '00000' } });
  const checkIn = await db.eventCheckIn.create({ data: { attendanceId: attendance.id, guestCount: 1 } });
  const surcharge = await db.eventSurcharge.create({ data: { checkInId: checkIn.id, orderId: order.id, unitPrice: 20_000, amount: 20_000 } });
  const room = await db.studyRoom.create({ data: { code: 'R1', name: 'Test room', capacity: 4, hourlyRate: 40_000, minimumDurationMinutes: 60, status: 'ACTIVE' } });
  const rental = await db.roomRental.create({ data: {
    roomId: room.id, roomChargeOrderId: order.id, contactName: 'Test guest', phone: '00000', guestCount: 1,
    checkedInAt: prior, expectedCheckoutAt: second, checkedOutAt: second,
    hourlyRate: 40_000, minimumDurationMinutes: 60, roundingMinutes: 15, amount: 40_000,
  } });
  const olderPayment = await payment(firstShift.id, 'CASH', 20_000, prior, [{ orderId: older.id, amount: 20_000 }], {
    time: prior, details: { fullyPaidOrderIds: [older.id], paidItems: [{ orderItemId: oldItem.id, quantity: 1 }] },
  });
  await payment(firstShift.id, 'CASH', 80_000, first, [
    { orderId: order.id, amount: 60_000 }, { eventSurchargeId: surcharge.id, amount: 20_000 },
  ], { time: first, details: { fullyPaidOrderIds: [] } });
  await payment(secondShift.id, 'BANK_TRANSFER', 40_000, lateRecorded, [{ roomRentalId: rental.id, amount: 40_000 }], {
    time: second, details: { fullyPaidOrderIds: [order.id], paidItems: [{ orderItemId: item.id, quantity: 3 }] },
  });
  await payment(secondShift.id, 'CASH', 10_000, second, [{ orderId: partial.id, amount: 10_000 }], {
    time: second, details: { fullyPaidOrderIds: [] },
  });
  await db.paymentTransaction.create({ data: {
    kind: 'COLLECTION', status: 'PENDING', method: 'BANK_TRANSFER', amount: 10_000, createdAt: second, receivedInShiftId: secondShift.id,
  } });
  const refundTx = await db.paymentTransaction.create({ data: {
    kind: 'REFUND', status: 'SUCCEEDED', method: 'BANK_TRANSFER', amount: 15_000, createdAt: second,
    receivedInShiftId: secondShift.id, paymentAllocations: { create: { orderId: older.id, amount: 15_000 } },
  } });
  const allocationId = olderPayment.paymentAllocations[0].id;
  const refund = await db.refundRequest.create({ data: {
    allocationId, amount: 15_000, status: 'COMPLETED', refundTransactionId: refundTx.id, createdAt: second, reason: 'Test return',
  } });
  await db.refundRequest.create({ data: { allocationId, amount: 5_000, status: 'APPROVED', createdAt: second, reason: 'Test pending refund' } });
  await db.auditLog.create({ data: {
    action: 'REFUND_COMPLETED', entityType: 'RefundRequest', entityKey: { id: refund.id }, createdAt: second,
    details: { transactionId: refundTx.id, returnedItems: [{ orderItemId: oldItem.id, quantity: 1 }] },
  } });
  return { firstShift, secondShift, order, partial, older, menuItem, program, refund };
}

test('BL-064 reporting and audit contracts on isolated MySQL', async (context) => {
  context.after(disconnectDatabase);
  assert.equal(await db.employee.count(), 0, 'Use a newly migrated empty database.');
  assert.equal(await db.paymentTransaction.count(), 0);
  const adminRole = await db.role.create({ data: {
    name: 'ADMIN', rolePermissions: { create: ['reports.read', 'audit.read'].map((code) => ({ permission: { create: { code } } })) },
  } });
  const staffRole = await db.role.create({ data: { name: 'EVENT_STAFF' } });
  const passwordHash = await hashPassword(password);
  const admin = await addEmployee('test-admin', adminRole.id, passwordHash);
  await addEmployee('test-staff', staffRole.id, passwordHash);
  const data = await fixtures(admin.id);
  const server = await serve(createApp(), context);

  async function login(identifier: string) {
    const response = await fetch(`${server}/api/v1/auth/login`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ identifier, password }),
    });
    assert.equal(response.status, 200);
    return response.headers.get('set-cookie')!.split(';')[0];
  }

  const cookie = await login('test-admin');
  const deniedCookie = await login('test-staff');
  const reportPath = '/collection-refund-reports';
  const request = (path: string, method = 'GET', session = cookie) => fetch(`${server}/api/v1${path}`, { method, headers: { cookie: session } });
  const reportQuery = (overrides: Record<string, string> = {}) => '?' + new URLSearchParams({ ...period, ...overrides });

  await context.test('executes movement and item evidence SQL against the migrated allocation view', async () => {
    const filters = collectionReportQuery.parse(period);
    const rows = await findCollectionMovements(db, filters);
    assert.equal(rows.length, 5);
    assert.equal((await findItemMovementEvidence(db, filters)).length, 4);
  });

  await context.test('reconciles sources, full and partial orders, Vietnam buckets, filters and empty pages', async () => {
    const response = await request(reportPath + reportQuery({ pageSize: '2' }));
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.deepEqual(report.summary, {
      collected: '130000', refunded: '15000', net: '115000', orderCount: 2,
      fullyCollectedOrderCount: 1, partiallyCollectedOrderCount: 1, unclassifiedOrderCount: 0, averagePayment: '65000.00',
      sources: [
        { source: 'ORDER_ITEMS', collected: '70000', refunded: '15000', net: '55000' },
        { source: 'EVENT_SURCHARGE', collected: '20000', refunded: '0', net: '20000' },
        { source: 'ROOM_RENTAL', collected: '40000', refunded: '0', net: '40000' },
      ],
    });
    assert.equal(report.dataStatus, 'COMPLETE');
    assert.deepEqual(report.buckets.map(({ period, orderCount, fullyCollectedOrderCount }: typeof report.summary) =>
      [period, orderCount, fullyCollectedOrderCount]), [['2026-12-05', 1, 0], ['2026-12-06', 2, 1]]);
    assert.deepEqual(report.pagination, { page: 1, pageSize: 2, totalItems: 5, totalPages: 3 });
    assert.equal(report.items.length, 2);
    assert.deepEqual(report.bestSellingItems, {
      status: 'COMPLETE', items: [{ menuItemId: data.menuItem.id, name: 'Test coffee', quantity: 2, salesValue: '40000' }],
    });

    const transfer = await (await request(reportPath + reportQuery({ method: 'BANK_TRANSFER', shiftId: String(data.secondShift.id) }))).json();
    assert.equal(transfer.summary.collected, '40000');
    assert.equal(transfer.summary.refunded, '15000');
    assert.equal(transfer.summary.fullyCollectedOrderCount, 1);
    assert.equal(transfer.items.find(({ kind }: { kind: string }) => kind === 'REFUND').orderId, data.older.id);
    const event = await (await request(reportPath + reportQuery({ eventId: String(data.program.id) }))).json();
    assert.equal(event.summary.collected, '20000');
    assert.equal(event.summary.orderCount, 1);
    assert.equal(event.bestSellingItems.status, 'FILTERED_OUT');
    const sourceResponse = await request(reportPath + reportQuery({ source: 'ORDER_ITEMS' }));
    assert.equal(sourceResponse.status, 200);
    const source = await sourceResponse.json();
    assert.equal(source.summary.collected, '70000');
    assert.equal(source.summary.refunded, '15000');
    assert.deepEqual([...new Set(source.items.map(({ source }: { source: string }) => source))], ['ORDER_ITEMS']);
    const earlier = await (await request(reportPath + reportQuery({ to: second.toISOString() }))).json();
    assert.equal(earlier.summary.partiallyCollectedOrderCount, 1);
    assert.equal(earlier.summary.refunded, '0');
    const laterReturn = await (await request(reportPath + reportQuery({
      from: second.toISOString(), orderId: String(data.older.id),
    }))).json();
    assert.deepEqual(laterReturn.bestSellingItems, {
      status: 'COMPLETE',
      items: [{ menuItemId: data.menuItem.id, name: 'Test coffee', quantity: -1, salesValue: '-20000' }],
    });
    const beyond = await (await request(reportPath + reportQuery({ page: '5', pageSize: '2' }))).json();
    assert.deepEqual(beyond.items, []);
    assert.equal(beyond.pagination.totalItems, 5);
  });

  await context.test('permissions, audit redaction, export logging and source preservation', async () => {
    const entry = await db.auditLog.create({ data: {
      employeeId: admin.id, action: 'RECORD_UPDATED', entityType: 'employee', entityKey: { id: admin.id },
      createdAt: second, details: { after: { status: 'ACTIVE', email: 'private@example.test' }, token: 'private' },
    } });
    const snapshot = async () => Promise.all([
      db.order.findMany({ orderBy: { id: 'asc' } }), db.paymentTransaction.findMany({ orderBy: { id: 'asc' } }),
      db.paymentAllocation.findMany({ orderBy: { id: 'asc' } }), db.refundRequest.findMany({ orderBy: { id: 'asc' } }),
    ]);
    const before = await snapshot();
    const countExports = () => db.auditLog.count({ where: { action: 'REPORT_EXPORTED' } });
    assert.equal(await countExports(), 0);
    const auditFilter = '?entityType=employee&entityId=' + admin.id;
    const auditResponse = await request('/audit-logs' + auditFilter);
    assert.equal(auditResponse.status, 200);
    assert.deepEqual((await auditResponse.json()).items.map(({ id }: { id: string }) => id), [String(entry.id)]);
    const detail = await request('/audit-logs/' + entry.id);
    assert.equal(detail.status, 200);
    assert.deepEqual((await detail.json()).details, { after: { status: 'ACTIVE' } });

    for (const path of [reportPath + reportQuery(), reportPath + '/export' + reportQuery(), '/audit-logs', '/audit-logs/export']) {
      assert.equal((await request(path, 'GET', deniedCookie)).status, 403, path);
    }
    const auditExport = await request('/audit-logs/export' + auditFilter);
    assert.equal(auditExport.status, 200);
    const logs = await auditExport.text();
    assert.match(logs, /RECORD_UPDATED/);
    assert.doesNotMatch(logs, /private/);
    const reportExport = await request(reportPath + '/export' + reportQuery());
    assert.equal(reportExport.status, 200);
    assert.match(await reportExport.text(), /,0,15000,-15000\r\n/);
    assert.equal((await request(reportPath + '/export' + reportQuery(), 'HEAD')).status, 200);
    assert.equal((await request('/audit-logs/export', 'HEAD')).status, 200);
    assert.deepEqual(await db.auditLog.findMany({ where: { action: 'REPORT_EXPORTED' }, orderBy: { id: 'asc' }, select: { employeeId: true, entityType: true } }), [
      { employeeId: admin.id, entityType: 'AuditLogExport' }, { employeeId: admin.id, entityType: 'CollectionRefundReport' },
    ]);
    const allLogs = await request('/audit-logs/export');
    assert.equal(allLogs.status, 200);
    const exportEntry = await db.auditLog.findFirstOrThrow({ where: { action: 'REPORT_EXPORTED' }, orderBy: { id: 'desc' } });
    assert.equal((await allLogs.text()).split('\r\n').some((row) => row.startsWith(`"${exportEntry.id}",`)), false);
    assert.equal(await countExports(), 3);
    assert.deepEqual(await snapshot(), before);
  });

  await context.test('audit detail preserves room extension and move evidence from MySQL', async () => {
    const roomEntries = [
      {
        action: 'ROOM_EXTENDED', details: {
          oldExpectedCheckout: '2026-12-06T12:00:00.000Z', newExpectedCheckout: '2026-12-06T13:00:00.000Z',
        },
      },
      { action: 'ROOM_MOVED', details: { oldRentalId: 6, newRentalId: 7, orderId: 111 } },
    ] as const;
    for (const { action, details } of roomEntries) {
      const entry = await db.auditLog.create({ data: {
        action, entityType: 'RoomRental', entityKey: { id: 7 }, details: { ...details, phone: 'private' },
      } });
      const response = await request('/audit-logs/' + entry.id);
      assert.equal(response.status, 200);
      assert.deepEqual((await response.json()).details, details);
    }
  });

  await context.test('audit detail returns approved changes and follows refund and order links', async () => {
    const recorded = await db.auditLog.create({ data: {
      action: 'RECORD_UPDATED', entityType: 'programs', entityKey: { id: data.program.id }, details: {
        before: { startsAt: first.toISOString(), revision: 1, email: 'private@example.test' },
        after: { startsAt: second.toISOString(), revision: 2, token: 'private' },
      },
    } });
    const change = await request('/audit-logs/' + recorded.id);
    assert.equal(change.status, 200);
    assert.deepEqual((await change.json()).details, {
      before: { startsAt: first.toISOString(), revision: 1 }, after: { startsAt: second.toISOString(), revision: 2 },
    });

    const refund = await db.refundRequest.findUniqueOrThrow({ where: { id: data.refund.id }, select: {
      refundTransactionId: true, allocation: { select: { transactionId: true } },
    } });
    const entry = await db.auditLog.findFirstOrThrow({ where: { action: 'REFUND_COMPLETED', entityType: 'RefundRequest' } });
    const response = await request('/audit-logs/' + entry.id);
    assert.equal(response.status, 200);
    assert.deepEqual((await response.json()).related, {
      orderIds: [data.older.id], transactionIds: [refund.allocation.transactionId, refund.refundTransactionId],
      shiftIds: [data.firstShift.id, data.secondShift.id],
    });
    assert.ok(refund.refundTransactionId);
    const transactionEntry = await db.auditLog.create({ data: {
      action: 'RECORD_UPDATED', entityType: 'PaymentTransaction', entityKey: { id: refund.refundTransactionId },
    } });
    const transactionResponse = await request('/audit-logs/' + transactionEntry.id);
    assert.equal(transactionResponse.status, 200);
    assert.deepEqual((await transactionResponse.json()).related, {
      orderIds: [data.older.id], transactionIds: [refund.allocation.transactionId, refund.refundTransactionId],
      shiftIds: [data.firstShift.id, data.secondShift.id],
    });
    const orderEntry = await db.auditLog.create({ data: { action: 'ORDER_CREATED', entityType: 'Order', entityKey: { id: data.older.id } } });
    const orderResponse = await request('/audit-logs/' + orderEntry.id);
    assert.equal(orderResponse.status, 200);
    assert.deepEqual((await orderResponse.json()).related, {
      orderIds: [data.older.id], transactionIds: [refund.allocation.transactionId, refund.refundTransactionId],
      shiftIds: [data.firstShift.id, data.secondShift.id],
    });
    const shiftEntry = await db.auditLog.create({ data: {
      action: 'SHIFT_CLOSED', entityType: 'CashierShift', entityKey: { id: data.firstShift.id },
      createdAt: periodEnd, details: { countedCash: 80_000, expectedCash: 100_000, explanation: 'private' },
    } });
    const shiftResponse = await request('/audit-logs/' + shiftEntry.id);
    assert.equal(shiftResponse.status, 200);
    const shift = await shiftResponse.json();
    assert.deepEqual(shift.details, { countedCash: 80_000, expectedCash: 100_000 });
    assert.deepEqual(shift.related.shiftIds, [data.firstShift.id]);
    assert.deepEqual(shift.related.orderIds, [data.order.id, data.older.id]);
    assert.equal(shift.related.transactionIds.length, 2);
    assert.ok(shift.related.transactionIds.includes(refund.allocation.transactionId));
  });

  await context.test('operational metrics match the portal contract without inventing missing evidence', async () => {
    const endsAt = new Date('2026-12-05T18:00:00Z');
    const published = await db.scheduleVersion.create({ data: { programId: data.program.id, version: 1, status: 'PUBLISHED' } });
    await db.program.update({ where: { id: data.program.id }, data: {
      status: 'PUBLISHED', startsAt: first, endsAt, publishedScheduleVersionId: published.id,
    } });
    const artist = await db.artist.create({ data: { stageName: 'Test artist', email: 'test-artist@example.test', kind: 'SOLO', status: 'ACTIVE' } });
    for (const startsAt of [first, second]) {
      await db.scheduleSlot.create({ data: {
        scheduleVersionId: published.id, startsAt, endsAt, kind: 'PERFORMANCE', stage: 'Main',
        artistAssignments: { create: { artistId: artist.id, status: 'PARTICIPATING' } },
      } });
    }
    await db.eventCheckIn.updateMany({ where: { attendance: { specialEventId: data.program.id } }, data: { createdAt: first } });
    for (const status of ['ARRIVED', 'NO_SHOW', 'HELD', 'HOLD_EXPIRED', 'CANCELLED'] as const) {
      const booking: Prisma.EventBookingUncheckedCreateInput = {
        specialEventId: data.program.id, status, contactName: `Test ${status}`, phone: '00000',
        channel: 'STAFF_ASSISTED', guestCount: 2, holdUntil: first, createdAt: prior,
      };
      if (status === 'ARRIVED' || status === 'HOLD_EXPIRED') booking.eventAttendance = { create: {
        specialEventId: data.program.id, eventCheckIns: { create: { guestCount: status === 'ARRIVED' ? 2 : 1, createdAt: second } },
      } };
      await db.eventBooking.create({ data: booking });
    }

    const submitted = new Date('2026-12-05T14:00:00Z');
    const preparation = { orderId: data.order.id, menuItemId: data.menuItem.id, quantity: 2, preparedQuantity: 2, unitPrice: 20_000, createdAt: submitted, updatedAt: second };
    const prepared = await db.orderItem.create({ data: preparation });
    await db.orderItem.create({ data: preparation });
    for (const time of ['2026-12-05T14:10:00Z', '2026-12-05T14:20:00Z']) {
      await db.auditLog.create({ data: { action: 'ITEM_PREPARED', entityType: 'OrderItem', entityKey: { id: prepared.id }, createdAt: new Date(time) } });
    }

    const room = await db.studyRoom.create({ data: {
      code: 'RUTIL', name: 'Utilization room', capacity: 4, hourlyRate: 40_000, minimumDurationMinutes: 30,
      status: 'MAINTENANCE', createdAt: prior, deletedAt: new Date('2026-12-06T00:30:00Z'),
    } });
    const checkedOutAt = new Date('2026-12-05T00:45:00Z');
    for (const time of ['2026-12-05T00:00:00Z', '2026-12-05T00:15:00Z']) {
      await db.roomRental.create({ data: {
        roomId: room.id, contactName: 'Utilization guest', phone: '00000', guestCount: 1,
        checkedInAt: new Date(time), checkedOutAt, expectedCheckoutAt: checkedOutAt,
        hourlyRate: 40_000, minimumDurationMinutes: 30, roundingMinutes: 15,
      } });
    }
    await db.cashierShift.update({ where: { id: data.secondShift.id }, data: { closedAt: endsAt, countedCash: 80_000 } });
    await db.auditLog.create({ data: {
      action: 'SHIFT_CLOSED', entityType: 'CashierShift', entityKey: { id: data.secondShift.id }, createdAt: endsAt,
      details: { expectedCash: 90_000 },
    } });
    await db.cashierShift.create({ data: { employeeId: admin.id, openedAt: second, closedAt: endsAt } });

    const path = '/reports/operational-metrics' + reportQuery({ to: '2026-12-06T23:59:59.999+07:00' });
    assert.equal((await request(path, 'GET', deniedCookie)).status, 403);
    const response = await request(path);
    assert.equal(response.status, 200);
    const metrics = await response.json();
    assert.equal(metrics.averagePreparationMinutes, 20);
    assert.deepEqual(metrics.events, [{ name: 'Reporting test event', bookings: 4, arrivals: 4, noShowRate: 1 / 3, revenue: 80_000 }]);
    assert.deepEqual(metrics.artists, [{ name: 'Test artist', events: 1, attendance: 4, revenue: 80_000 }]);
    assert.deepEqual(metrics.roomUtilization.filter(({ room }: { room: string }) => room === 'Utilization room').slice(0, 2), [
      { room: 'Utilization room', slot: '07:00-07:30', utilizationRate: 0.5 },
      { room: 'Utilization room', slot: '07:30-08:00', utilizationRate: 0.5 },
    ]);
    assert.deepEqual(metrics.shifts, [
      { shiftId: data.firstShift.id, countedCash: 80_000, expectedCash: 100_000, explanation: null },
      { shiftId: data.secondShift.id, countedCash: 80_000, expectedCash: 90_000, explanation: null },
    ]);
    assert.equal(metrics.dataStatus, 'MISSING_DATA');
    assert.deepEqual(metrics.issues, [
      'PREPARATION_EVENTS_MISSING', 'BOOKING_OUTCOMES_UNRESOLVED', 'SHIFT_CLOSE_EVIDENCE_MISSING',
      'SHIFT_OTHER_CASH_MOVEMENTS_UNAVAILABLE',
    ]);
  });

  await context.test('event and artist revenue include later collections and refunds without repeating counts', async () => {
    const from = '2026-12-06T01:00:00Z';
    const to = '2026-12-06T02:00:00Z';
    const occurredAt = new Date(from);
    const shift = await db.cashierShift.create({ data: { employeeId: admin.id, openedAt: occurredAt } });
    await payment(shift.id, 'BANK_TRANSFER', 4_000, occurredAt, [{ orderId: data.order.id, amount: 4_000 }], {
      time: occurredAt, details: { fullyPaidOrderIds: [] },
    });

    const allocation = await db.paymentAllocation.findFirstOrThrow({ where: {
      eventSurcharge: { orderId: data.order.id },
    } });
    const refundTx = await db.paymentTransaction.create({ data: {
      kind: 'REFUND', status: 'SUCCEEDED', method: 'BANK_TRANSFER', amount: 5_000, createdAt: occurredAt, receivedInShiftId: shift.id,
    } });
    const refund = await db.refundRequest.create({ data: {
      allocationId: allocation.id, amount: 5_000, reason: 'Later surcharge refund', status: 'COMPLETED',
      refundTransactionId: refundTx.id, createdAt: occurredAt,
    } });
    await db.auditLog.create({ data: {
      action: 'REFUND_COMPLETED', entityType: 'RefundRequest', entityKey: { id: refund.id }, createdAt: occurredAt,
      details: { transactionId: refundTx.id },
    } });

    const response = await request('/reports/operational-metrics' + reportQuery({ from, to }));
    assert.equal(response.status, 200);
    const metrics = await response.json();
    assert.deepEqual(metrics.events, [{ name: 'Reporting test event', bookings: 0, arrivals: 0, noShowRate: 0, revenue: -1_000 }]);
    assert.deepEqual(metrics.artists, [{ name: 'Test artist', events: 0, attendance: 0, revenue: -1_000 }]);
    assert.deepEqual(metrics.roomUtilization, []);
    assert.equal(metrics.dataStatus, 'COMPLETE');
  });

  await context.test('missing and duplicate settlement events do not inflate money or become confirmed partials', async () => {
    const day = { from: '2026-12-08T00:00:00Z', to: '2026-12-09T00:00:00Z' };
    const time = new Date(day.from);
    const good = await payment(data.secondShift.id, 'BANK_TRANSFER', 1_000, time, [{ orderId: data.partial.id, amount: 1_000 }], {
      time, details: {},
    });
    const dup = await payment(data.secondShift.id, 'BANK_TRANSFER', 500, time, [{ orderId: data.partial.id, amount: 500 }], {
      time, details: { fullyPaidOrderIds: [] },
    });
    await db.auditLog.create({ data: {
      action: 'PAYMENT_CONFIRMED', entityType: 'PaymentTransaction', entityKey: { id: dup.id },
      createdAt: time, details: { fullyPaidOrderIds: [] },
    } });
    const response = await request(reportPath + reportQuery(day));
    assert.equal(response.status, 200);
    const report = await response.json();
    assert.equal(report.dataStatus, 'MISSING_DATA');
    assert.equal(report.summary.collected, '1000');
    assert.equal(report.summary.unclassifiedOrderCount, 1);
    assert.equal(report.summary.partiallyCollectedOrderCount, 0);
    assert.deepEqual(report.items.map(({ transactionId }: { transactionId: number }) => transactionId), [good.id]);
  });

  await context.test('audit page and filtered count see one snapshot across a committed insert', async () => {
    const entityType = 'Bl064Snapshot';
    const data = { action: 'RECORD_CREATED' as const, entityType };
    const firstRecord = await db.auditLog.create({ data });
    let inserted = false;
    const filters = auditListQuery.parse({ entityType });
    const page = await db.$transaction((tx) => {
      const reader = new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== 'auditLog') return Reflect.get(target, key, receiver);
          return new Proxy(target.auditLog, {
            get(delegate, method, delegateReceiver) {
              if (method !== 'findMany') return Reflect.get(delegate, method, delegateReceiver);
              return async (args: Prisma.AuditLogFindManyArgs) => {
                const rows = await delegate.findMany(args);
                // Outside the interactive transaction, this write commits on another connection.
                await db.auditLog.create({ data });
                inserted = true;
                return rows;
              };
            },
          });
        },
      });
      return findAuditPage(reader, filters);
    }, { isolationLevel: 'RepeatableRead' });
    assert.equal(inserted, true);
    assert.equal(page.count, 1);
    assert.deepEqual(page.rows.map(({ id }) => id), [firstRecord.id]);
    assert.equal(await db.auditLog.count({ where: { entityType } }), 2);
  });

  await context.test('movement summary and page share a snapshot across a committed collection', async () => {
    const order = await db.order.create({ data: {
      createdInShiftId: data.secondShift.id, serviceType: 'TAKEAWAY', status: 'OPEN', totalAmount: 2_000,
    } });
    const filters = collectionReportQuery.parse({
      from: '2026-12-10T00:00:00Z', to: '2026-12-11T00:00:00Z', orderId: String(order.id),
    });
    const time = new Date(filters.from);
    await db.$transaction(async (reader) => {
      assert.deepEqual(await findCollectionMovements(reader, filters), []);
      await payment(data.secondShift.id, 'CASH', 500, time, [{ orderId: order.id, amount: 500 }], {
        time, details: { fullyPaidOrderIds: [] },
      });
      assert.deepEqual(await findMovementPage(reader, filters), []);
    }, { isolationLevel: 'RepeatableRead' });
    assert.equal((await findMovementPage(db, filters)).length, 1);
  });

  await context.test('uses the earliest conflicting event when settlement was recorded after the cutoff', async () => {
    const order = await db.order.create({ data: {
      createdInShiftId: data.secondShift.id, serviceType: 'TAKEAWAY', status: 'OPEN', totalAmount: 2_000,
    } });
    const day = { from: '2026-12-12T00:00:00Z', to: '2026-12-13T00:00:00Z', orderId: String(order.id) };
    const [firstEffect, secondEffect, recordedAt] = [
      '2026-12-12T01:00:00Z', '2026-12-12T02:00:00Z', '2026-12-13T04:00:00Z',
    ].map((value) => new Date(value));
    await payment(data.secondShift.id, 'CASH', 500, secondEffect, [{ orderId: order.id, amount: 500 }], {
      time: secondEffect, details: { fullyPaidOrderIds: [] },
    });
    const disputed = await payment(data.secondShift.id, 'CASH', 1_500, recordedAt, [{ orderId: order.id, amount: 1_500 }], {
      time: secondEffect, details: { fullyPaidOrderIds: [order.id] },
    });
    await db.auditLog.create({ data: {
      action: 'PAYMENT_CONFIRMED', entityType: 'PaymentTransaction', entityKey: { id: disputed.id },
      createdAt: firstEffect, details: { fullyPaidOrderIds: [] },
    } });

    const rows = await findCollectionMovements(db, collectionReportQuery.parse(day));
    assert.equal(rows.length, 1);
    assert.deepEqual(rows[0].unknownSince, firstEffect);
    const response = await request(reportPath + reportQuery(day));
    assert.equal(response.status, 200);
    const { summary } = await response.json();
    assert.equal(summary.collected, '500');
    assert.equal(summary.unclassifiedOrderCount, 1);
    assert.equal(summary.partiallyCollectedOrderCount, 0);
  });

  await context.test('requires every settlement array element to be a numeric order ID', async () => {
    const day = { from: '2026-12-14T00:00:00Z', to: '2026-12-15T00:00:00Z' };
    const time = new Date(day.from);
    const payloads = [
      (id: number) => [String(id)],
      (id: number) => [id, 'invalid'],
      (id: number) => [id],
      () => [],
    ];
    for (const ids of payloads) {
      const order = await db.order.create({ data: {
        createdInShiftId: data.secondShift.id, serviceType: 'TAKEAWAY', status: 'OPEN', totalAmount: 2_000,
      } });
      await payment(data.secondShift.id, 'CASH', 1_000, time, [{ orderId: order.id, amount: 1_000 }], {
        time, details: { fullyPaidOrderIds: ids(order.id), paidItems: [] },
      });
    }
    const response = await request(reportPath + reportQuery(day));
    assert.equal(response.status, 200);
    const { summary, issues } = await response.json();
    assert.equal(summary.orderCount, 4);
    assert.equal(summary.collected, '4000');
    assert.equal(summary.averagePayment, '1000.00');
    assert.equal(summary.unclassifiedOrderCount, 2);
    assert.equal(summary.fullyCollectedOrderCount, 1);
    assert.equal(summary.partiallyCollectedOrderCount, 1);
    assert.ok(issues.includes('ORDER_SETTLEMENT_EVIDENCE_MISSING'));
  });
});
