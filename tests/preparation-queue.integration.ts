import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import test from 'node:test';
import mariadb from 'mariadb';
import { createApp } from '../src/app.ts';
import { createDatabaseOptions } from '../src/database/connection-options.ts';
import { disconnectDatabase, getPrisma } from '../src/database/prisma.ts';
import { serve } from './support/http-fixture.ts';
import { isolatedTestDatabaseUrl } from './support/test-database.ts';
import { withRollbackTrigger } from './support/rollback-trigger.ts';

const target = isolatedTestDatabaseUrl(
  process.env.PREPARATION_TEST_DATABASE_URL, 'PREPARATION_TEST_DATABASE_URL', 'cafeinn_bl059_',
);
process.env.DATABASE_URL = target;

test('preparation reads and updates confirmed orders atomically on MySQL', async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);
  const db = getPrisma();
  const suffix = randomBytes(3).toString('hex');
  const now = Date.now();
  const orderTime = new Date(now);
  const old = new Date(now - 20 * 60_000);
  const recent = new Date(now - 60_000);
  const role = await db.role.upsert({ where: { name: 'SALES_STAFF' }, create: { name: 'SALES_STAFF' }, update: {} });
  const permission = await db.permission.upsert({
    where: { code: 'sales.manage' }, create: { code: 'sales.manage' }, update: {},
  });
  await db.rolePermission.upsert({
    where: { roleId_permissionId: { roleId: role.id, permissionId: permission.id } },
    create: { roleId: role.id, permissionId: permission.id },
    update: {},
  });
  async function staff(label: string) {
    const username = `${label}${suffix}`;
    const employee = await db.employee.create({
      data: { username, email: `${username}@example.test`, fullName: username, passwordHash: 'unused', status: 'ACTIVE',
        employeeRoles: { create: { roleId: role.id } } },
    });
    const token = randomBytes(32).toString('hex');
    await db.authSession.create({ data: {
      employeeId: employee.id, tokenDigest: createHash('sha256').update(token).digest('hex'),
      expiresAt: new Date(now + 60_000),
    } });
    return { employee, cookie: `cafeinn_session=${token}` };
  }
  const first = await staff('prep');
  const second = await staff('bar');
  const shift = await db.cashierShift.create({ data: {
    employeeId: first.employee.id, openedAt: old, closedAt: recent, countedCash: 0,
  } });
  const category = await db.menuCategory.create({ data: { name: `Drinks ${suffix}` } });
  const tea = await db.menuItem.create({ data: { name: 'Tea', categoryId: category.id, unitPrice: 12_000, status: 'AVAILABLE' } });
  const order = await db.order.create({ data: {
    serviceType: 'TAKEAWAY', status: 'OPEN', totalAmount: 36_000, createdInShiftId: shift.id, createdAt: orderTime,
    orderItems: { create: [
      { menuItemId: tea.id, quantity: 3, cancelledQuantity: 1, unitPrice: 12_000, createdAt: old },
      { menuItemId: tea.id, quantity: 1, unitPrice: 12_000, createdAt: recent },
    ] },
  }, include: { orderItems: { orderBy: { id: 'asc' } } } });
  const other = await db.order.create({ data: {
    serviceType: 'TAKEAWAY', status: 'PAID', totalAmount: 12_000, createdInShiftId: shift.id,
    orderItems: { create: { menuItemId: tea.id, quantity: 1, unitPrice: 12_000 } },
  } });
  const [oldLine, recentLine] = order.orderItems;
  const listPath = '/api/v1/preparation-queue';
  const code = `DH${String(order.id).padStart(3, '0')}`;
  const writePath = `${listPath}/${order.id}/prepare`;
  const operation = () => `${order.id}:${randomUUID()}`;
  async function request(path: string, body?: object, cookie = first.cookie) {
    const response = await fetch(base + path, {
      method: body ? 'POST' : 'GET',
      headers: { cookie, 'content-type': 'application/json' },
      body: body && JSON.stringify(body),
    });
    return { status: response.status, data: await response.json() };
  }

  const pending = await request(`${listPath}?search=${code}&serviceType=TAKEAWAY`);
  assert.equal(pending.status, 200, JSON.stringify(pending.data));
  assert.equal(pending.data.items[0].oldestPendingAt, old.toISOString());
  assert.equal(pending.data.items[0].deadlineAt, new Date(old.getTime() + 15 * 60_000).toISOString());
  assert.equal(pending.data.pagination.totalItems, 1);
  const outside = await request(`${listPath}?search=${code}&page=2`);
  assert.deepEqual(outside.data.items, []);
  assert.equal(outside.data.pagination.totalItems, 1);

  const table = await db.diningTable.create({ data: {
    code: `T${suffix}`, seats: 4, status: 'ACTIVE', occupancy: 'OCCUPIED',
    area: { create: { name: `Area ${suffix}`, kind: 'REGULAR', status: 'ACTIVE' } },
  } });
  const tableOrder = await db.order.create({ data: {
    serviceType: 'DINE_IN', status: 'OPEN', totalAmount: 12_000, createdInShiftId: shift.id,
    diningTableId: table.id, orderItems: { create: { menuItemId: tea.id, quantity: 1, unitPrice: 12_000 } },
  } });
  for (const search of [table.code, `Bàn ${table.code}`, `Table ${table.code}`]) {
    const query = new URLSearchParams({ search, serviceType: 'DINE_IN' });
    const matches = await request(`${listPath}?${query}`);
    assert.equal(matches.status, 200, JSON.stringify(matches.data));
    assert.deepEqual(matches.data.items.map(({ orderId }: { orderId: number }) => orderId), [tableOrder.id], search);
    assert.equal(matches.data.items[0].location, table.code);
    assert.equal(matches.data.pagination.totalItems, 1);
  }

  const invalid = await request(writePath, { operationId: operation(), lines: [
    { orderItemId: oldLine.id, quantity: 1 }, { orderItemId: recentLine.id, quantity: 2 },
  ] });
  assert.equal(invalid.status, 409);
  assert.equal(invalid.data.error.remainingQuantity, 1);
  assert.equal((await db.orderItem.findUniqueOrThrow({ where: { id: oldLine.id } })).preparedQuantity, 0);

  const body = { operationId: operation(), lines: [{ orderItemId: oldLine.id, quantity: 1 }] };
  const trigger = await mariadb.createConnection(createDatabaseOptions(target));
  await withRollbackTrigger(trigger, async () => {
    const rolledBack = await request(writePath, body);
    assert.equal(rolledBack.status, 500);
    assert.equal((await db.orderItem.findUniqueOrThrow({ where: { id: oldLine.id } })).preparedQuantity, 0);
  }, 'ITEM_PREPARED');
  const prepared = await request(writePath, body);
  assert.equal(prepared.status, 200, JSON.stringify(prepared.data));
  assert.equal(prepared.data.order.items[0].remainingQuantity, 1);
  assert.equal(typeof prepared.data.order.serverTime, 'string');
  await disconnectDatabase();
  const replay = await request(writePath, body);
  assert.equal(replay.status, 409, 'The persisted operation must return PREPARATION_ALREADY_PROCESSED.');
  assert.equal(replay.data.error.code, 'PREPARATION_ALREADY_PROCESSED');
  assert.equal((await request(writePath, body, second.cookie)).data.error.code, 'PREPARATION_OPERATION_CONFLICT');

  const contenders = await Promise.all([first, second].map(({ cookie }) =>
    request(writePath, { ...body, operationId: operation() }, cookie),
  ));
  assert.equal(contenders.filter(({ status }) => status === 200).length, 1);
  assert.equal(contenders.filter(({ data }) => data.error?.code === 'PREPARE_QUANTITY_INVALID').length, 1);
  const remaining = await request(`${listPath}/${order.id}`);
  assert.equal(remaining.data.oldestPendingAt, recent.toISOString());
  const complete = await request(writePath, { operationId: operation(), all: true });
  assert.equal(complete.status, 200);
  assert.equal(complete.data.order.pendingUnits, 0);
  assert.equal(complete.data.order.deadlineAt, null);
  assert.equal(complete.data.order.status, 'OPEN');
  assert.equal(await getPrisma().orderItem.count({ where: { orderId: other.id, preparedQuantity: 0 } }), 1);
  const completed = await request(`${listPath}?tab=prepared&search=${code}`);
  assert.equal(completed.data.items[0].orderId, order.id);
  assert.equal(completed.data.counts.pending, 0);

  const database = getPrisma();
  await assert.rejects(database.orderItem.update({
    where: { id: oldLine.id }, data: { preparedQuantity: 3 },
  }), /chk_order_items_quantities/);
  const roomData = { status: 'ACTIVE' as const, capacity: 4, hourlyRate: 30_000, minimumDurationMinutes: 30 };
  const originalRoom = await database.studyRoom.create({ data: { ...roomData, code: `A${suffix}`, name: 'First room' } });
  const interimRoom = await database.studyRoom.create({ data: { ...roomData, code: `B${suffix}`, name: 'Interim room' } });
  const currentRoom = await database.studyRoom.create({ data: { ...roomData, code: `C${suffix}`, name: 'Current room' } });
  const rentalData = { guestCount: 2, contactName: 'Room guest', phone: '0900000000',
    hourlyRate: 30_000, minimumDurationMinutes: 30, roundingMinutes: 15,
    expectedCheckoutAt: new Date(now + 3_600_000) };
  const originalRental = await database.roomRental.create({ data: {
    ...rentalData, roomId: originalRoom.id, checkedInAt: old, checkedOutAt: recent,
  } });
  const interimRental = await database.roomRental.create({ data: {
    ...rentalData, roomId: interimRoom.id, checkedInAt: recent, checkedOutAt: orderTime,
  } });
  const currentRental = await database.roomRental.create({ data: {
    ...rentalData, roomId: currentRoom.id, checkedInAt: orderTime,
  } });
  const roomOrder = await database.order.create({ data: {
    status: 'PAID', serviceType: 'STUDY_ROOM', totalAmount: 12_000, createdInShiftId: shift.id, roomRentalId: originalRental.id,
    orderItems: { create: { menuItemId: tea.id, quantity: 1, unitPrice: 12_000, createdAt: old } },
  } });
  await database.auditLog.create({ data: {
    action: 'ROOM_MOVED', entityType: 'RoomRental', entityKey: { id: interimRental.id },
    details: { oldRentalId: originalRental.id, newRentalId: interimRental.id },
  } });
  await database.auditLog.create({ data: {
    action: 'ROOM_MOVED', entityType: 'RoomRental', entityKey: { id: currentRental.id },
    details: { from_rental_id: interimRental.id, to_rental_id: currentRental.id },
  } });
  const roomQueue = await request(`${listPath}?serviceType=STUDY_ROOM&search=${currentRoom.code}`);
  assert.equal(roomQueue.status, 200, JSON.stringify(roomQueue.data));
  assert.equal(roomQueue.data.items.length, 1, 'Preparation must follow both forms of room-transfer audit payload.');
  assert.equal(roomQueue.data.items[0].orderId, roomOrder.id);
  assert.equal(roomQueue.data.items[0].status, 'PAID');
  assert.equal((await request(`${listPath}/${roomOrder.id}`)).data.location, `${currentRoom.code} · Current room`);
});
