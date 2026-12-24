import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import {
  createRefundRequestOutput,
  itemCancellationOutput,
  orderCancellationOutput,
  refundRequestDto,
  refundRequestListOutput,
} from "../src/modules/refunds/refunds.schema.ts";
import { hashPassword } from "../src/modules/auth/auth-password.ts";
import { login, requestJson } from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import {
  addHours,
  linkRentalToOrder,
  ORDERS_STAFF_PASSWORD,
  POS_NOON,
  seedCollection,
  seedDiningTable,
  seedEventSurcharge,
  seedOrder,
  seedOrderItem,
  seedOrderLine,
  seedOrdersBase,
  seedOrderStaff,
  seedRental,
} from "./support/orders-fixture.ts";
import { refundsTestDatabaseUrl } from "./support/refunds-test-database.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
process.env.DATABASE_URL = refundsTestDatabaseUrl(
  process.env.REFUNDS_TEST_DATABASE_URL,
);

const db = getPrisma();
const ordersPath = "/api/v1/orders";
const refundsPath = "/api/v1/refunds";
const itemCancellationPath = (orderId: number, itemId: number) =>
  `${ordersPath}/${orderId}/items/${itemId}/cancellations`;
const orderCancelPath = (orderId: number) => `${ordersPath}/${orderId}/cancel`;
const refundDetailPath = (id: number) => `${refundsPath}/${id}`;
const refundApprovePath = (id: number) => `${refundsPath}/${id}/approve`;
const refundRejectPath = (id: number) => `${refundsPath}/${id}/reject`;

async function seedRefundStaff() {
  const passwordHash = await hashPassword(ORDERS_STAFF_PASSWORD);
  const requestPerm = await db.permission.create({
    data: { code: "refunds.request" },
  });
  const approvePerm = await db.permission.create({
    data: { code: "refunds.approve" },
  });
  const salesRole = await db.role.findUniqueOrThrow({
    where: { name: "SALES_STAFF" },
  });
  await db.rolePermission.create({
    data: { roleId: salesRole.id, permissionId: requestPerm.id },
  });
  const approverRole = await db.role.create({
    data: {
      name: "ADMIN",
      rolePermissions: { create: { permissionId: approvePerm.id } },
    },
  });
  const requester = await db.employee.create({
    data: {
      username: "refund-requester",
      email: "refund-requester@example.test",
      fullName: "Refund Requester",
      passwordHash,
      status: "ACTIVE",
      employeeRoles: { create: { roleId: salesRole.id } },
    },
  });
  const approver = await db.employee.create({
    data: {
      username: "refund-approver",
      email: "refund-approver@example.test",
      fullName: "Refund Approver",
      passwordHash,
      status: "ACTIVE",
      employeeRoles: { create: { roleId: approverRole.id } },
    },
  });
  return { requester, approver };
}

async function refundAudits(action: "REFUND_REQUESTED" | "REFUND_APPROVED" | "REFUND_REJECTED", refundId: number) {
  const rows = await db.auditLog.findMany({
    where: { action, entityType: "RefundRequest" },
    orderBy: { id: "asc" },
  });
  return rows.filter(
    (row) => (row.entityKey as { id?: number } | null)?.id === refundId,
  );
}

function auditDetails(row: { details: unknown }): Record<string, unknown> {
  assert.ok(row.details !== null && typeof row.details === "object");
  return row.details as Record<string, unknown>;
}

async function orderUpdatedAudits(orderId: number) {
  const rows = await db.auditLog.findMany({
    where: { action: "RECORD_UPDATED", entityType: "Order" },
    orderBy: { id: "asc" },
  });
  return rows.filter(
    (row) => (row.entityKey as { id?: number } | null)?.id === orderId,
  );
}

async function pendingUnitsForOrder(orderId: number, cookie: string, base: string) {
  const response = await requestJson(
    base,
    "GET",
    "/api/v1/preparation-queue?tab=pending&pageSize=50",
    cookie,
  );
  assert.equal(response.status, 200);
  const row = (response.body.items as { orderId: number; pendingUnits: number }[])
    .find((item) => item.orderId === orderId);
  return row?.pendingUnits ?? 0;
}

test("item and order cancellation contracts on isolated MariaDB", async (context) => {
  context.after(disconnectDatabase);
  assert.equal(await db.employee.count(), 0, "Use a newly migrated, empty test database.");
  const base = await seedOrdersBase(db);
  const staff = await seedOrderStaff(db);
  const refundStaff = await seedRefundStaff();
  const server = await serve(createApp(), context);
  const cashier = await login(server, "orders-cashier", ORDERS_STAFF_PASSWORD);
  const floor = await login(server, "orders-floor", ORDERS_STAFF_PASSWORD);
  const requester = await login(server, "refund-requester", ORDERS_STAFF_PASSWORD);
  const approver = await login(server, "refund-approver", ORDERS_STAFF_PASSWORD);

  await context.test("cancels part of an uncollected line, drops queue, preserves attached charges, and replays idempotently", async () => {
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      totalAmount: 180_000,
    });
    const line = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 4,
      unitPrice: 25_000,
      preparedQuantity: 1,
    });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: order.id,
      amount: 30_000,
    });
    const checkedOutAt = addHours(POS_NOON, 1);
    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
      checkedOutAt,
      amount: 50_000,
      roomChargeOrderId: order.id,
    });
    assert.equal(await pendingUnitsForOrder(order.id, cashier.cookie, server), 3);

    const body = { quantity: 2, reason: "  Guest cancelled  ", requestKey: "item-cancel-1" };
    const created = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      body,
    );
    assert.equal(created.status, 201);
    const result = itemCancellationOutput.parse(created.body);
    assert.equal(result.replayed, false);
    assert.deepEqual(result.refundRequests, []);
    assert.equal(result.cancellation.orderId, order.id);
    assert.equal(result.cancellation.orderItemId, line.id);
    assert.equal(result.cancellation.employeeId, staff.cashier.id);
    assert.equal(result.cancellation.quantity, 2);
    assert.equal(result.cancellation.reason, "Guest cancelled");
    assert.equal(result.item.quantity, 4);
    assert.equal(result.item.preparedQuantity, 1);
    assert.equal(result.item.cancelledQuantity, 2);
    assert.equal(result.item.remainingQuantity, 1);
    assert.equal(result.item.lineTotal, 50_000);
    assert.equal(result.order.itemsAmount, 50_000);
    assert.equal(result.order.surchargeAmount, 30_000);
    assert.equal(result.order.roomCharge, 50_000);
    assert.equal(result.order.totalAmount, 130_000);

    const storedLine = await db.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    assert.equal(storedLine.quantity, 4);
    assert.equal(storedLine.preparedQuantity, 1);
    assert.equal(storedLine.cancelledQuantity, 2);
    const storedOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(storedOrder.totalAmount, 130_000);
    assert.equal(storedOrder.status, "OPEN");
    const requests = await db.itemCancellationRequest.findMany({
      where: { orderItemId: line.id },
      orderBy: { id: "asc" },
    });
    assert.equal(requests.length, 1);
    const request = requests[0];
    assert.ok(request);
    assert.equal(request.employeeId, staff.cashier.id);
    assert.equal(request.quantity, 2);
    assert.equal(request.reason, "Guest cancelled");
    assert.equal(request.requestKey, "item-cancel-1");
    assert.match(request.requestFingerprint ?? "", /^[a-f0-9]{64}$/);
    const cancelledAudits = await db.auditLog.findMany({
      where: { action: "ITEM_CANCELLED" },
      orderBy: { id: "asc" },
    });
    assert.equal(cancelledAudits.length, 1);
    const auditRow = cancelledAudits[0];
    assert.ok(auditRow);
    assert.equal(auditRow.employeeId, staff.cashier.id);
    assert.equal((auditRow.entityKey as { id?: number } | null)?.id, request.id);
    const details = auditDetails(auditRow);
    assert.equal(details.orderId, order.id);
    assert.equal(details.orderItemId, line.id);
    assert.equal(details.quantity, 2);
    assert.equal(details.reason, "Guest cancelled");
    assert.deepEqual(details.before, { cancelledQuantity: 0, remainingQuantity: 3 });
    assert.deepEqual(details.after, { cancelledQuantity: 2, remainingQuantity: 1 });

    const storedSurcharge = await db.eventSurcharge.findUniqueOrThrow({ where: { id: surcharge.id } });
    assert.equal(storedSurcharge.amount, 30_000);
    const storedRental = await db.roomRental.findUniqueOrThrow({ where: { id: rental.id } });
    assert.equal(storedRental.amount, 50_000);
    assert.equal(storedRental.checkedOutAt?.getTime(), checkedOutAt.getTime());
    assert.equal(storedRental.roomChargeOrderId, order.id);
    assert.equal(await pendingUnitsForOrder(order.id, cashier.cookie, server), 1);

    const replay = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      body,
    );
    assert.equal(replay.status, 200);
    const replayed = itemCancellationOutput.parse(replay.body);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.cancellation.id, result.cancellation.id);
    assert.equal(replayed.item.cancelledQuantity, 2);
    assert.equal(replayed.order.totalAmount, 130_000);
    assert.equal(
      await db.itemCancellationRequest.count({ where: { orderItemId: line.id } }),
      1,
    );
    assert.equal(await db.auditLog.count({ where: { action: "ITEM_CANCELLED" } }), 1);

    const conflict = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { ...body, quantity: 1 },
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, "ITEM_CANCELLATION_REQUEST_CONFLICT");

    const preparedPortion = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { quantity: 2, reason: "Prepared portion", requestKey: "item-cancel-prepared" },
    );
    assert.equal(preparedPortion.status, 409);
    assert.equal(preparedPortion.body.error.code, "ITEM_CANCEL_EXCEEDS_REMAINING");
    const unchanged = await db.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    assert.equal(unchanged.cancelledQuantity, 2);
    assert.equal(
      await db.itemCancellationRequest.count({ where: { orderItemId: line.id } }),
      1,
    );
  });

  await context.test("rejects over-cancel beyond ordered minus prepared and cancelled quantities", async () => {
    const { order, line } = await seedOrderLine(db, {
      shiftId: base.shift.id,
      menuItemId: base.menuItem.id,
      quantity: 3,
      unitPrice: 20_000,
      preparedQuantity: 1,
    });
    const overCancel = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { quantity: 3, reason: "Too many", requestKey: "over-cancel-1" },
    );
    assert.equal(overCancel.status, 409);
    assert.equal(overCancel.body.error.code, "ITEM_CANCEL_EXCEEDS_REMAINING");

    const allowed = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { quantity: 2, reason: "Remaining two", requestKey: "over-cancel-2" },
    );
    assert.equal(allowed.status, 201);
    const result = itemCancellationOutput.parse(allowed.body);
    assert.equal(result.item.cancelledQuantity, 2);
    assert.equal(result.item.remainingQuantity, 0);
    assert.equal(result.order.totalAmount, 20_000);

    const exhausted = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { quantity: 1, reason: "None left", requestKey: "over-cancel-3" },
    );
    assert.equal(exhausted.status, 409);
    assert.equal(exhausted.body.error.code, "ITEM_CANCEL_EXCEEDS_REMAINING");
    const stored = await db.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    assert.equal(stored.quantity, 3);
    assert.equal(stored.preparedQuantity, 1);
    assert.equal(stored.cancelledQuantity, 2);
    assert.equal(await db.itemCancellationRequest.count({ where: { orderItemId: line.id } }), 1);
  });

  await context.test("cancels an uncollected order, audits status change, and clears the open-order table blocker without releasing the table", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "C1" });
    await db.diningTable.update({
      where: { id: table.id },
      data: { occupancy: "OCCUPIED" },
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      diningTableId: table.id,
      totalAmount: 25_000,
    });
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });

    const blocked = await requestJson(
      server,
      "POST",
      `/api/v1/tables/${table.id}/release`,
      cashier.cookie,
    );
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, "TABLE_HAS_OPEN_ORDER");

    const cancelled = await requestJson(
      server,
      "POST",
      orderCancelPath(order.id),
      cashier.cookie,
      { reason: "  Guest walked out  " },
    );
    assert.equal(cancelled.status, 200);
    const result = orderCancellationOutput.parse(cancelled.body);
    assert.equal(result.orderId, order.id);
    assert.equal(result.status, "CANCELLED");
    assert.equal(result.reason, "Guest walked out");

    const storedOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(storedOrder.status, "CANCELLED");
    const storedTable = await db.diningTable.findUniqueOrThrow({ where: { id: table.id } });
    assert.equal(storedTable.occupancy, "OCCUPIED", "order cancellation must not release the table");
    const storedShift = await db.cashierShift.findUniqueOrThrow({ where: { id: base.shift.id } });
    assert.equal(storedShift.closedAt, null, "order cancellation must not close the shift");

    const audits = await orderUpdatedAudits(order.id);
    assert.equal(audits.length, 1);
    const auditRow = audits[0];
    assert.ok(auditRow);
    assert.equal(auditRow.employeeId, staff.cashier.id);
    const details = auditDetails(auditRow);
    assert.equal(details.reason, "Guest walked out");
    assert.deepEqual(details.before, { status: "OPEN" });
    assert.deepEqual(details.after, { status: "CANCELLED" });

    const repeat = await requestJson(
      server,
      "POST",
      orderCancelPath(order.id),
      cashier.cookie,
      { reason: "Again" },
    );
    assert.equal(repeat.status, 409);
    assert.equal(repeat.body.error.code, "ORDER_CANCELLED");

    const released = await requestJson(
      server,
      "POST",
      `/api/v1/tables/${table.id}/release`,
      cashier.cookie,
    );
    assert.equal(released.status, 204);
    const releasedTable = await db.diningTable.findUniqueOrThrow({ where: { id: table.id } });
    assert.equal(releasedTable.occupancy, "VACANT");
  });

  await context.test("cancels a study-room order without ending the active rental", async () => {
    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: rental.id,
      totalAmount: 25_000,
    });
    await linkRentalToOrder(db, rental.id, order.id);
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const cancelled = await requestJson(
      server,
      "POST",
      orderCancelPath(order.id),
      cashier.cookie,
      { reason: "Room order abandoned" },
    );
    assert.equal(cancelled.status, 200);
    assert.equal(orderCancellationOutput.parse(cancelled.body).status, "CANCELLED");
    const storedRental = await db.roomRental.findUniqueOrThrow({ where: { id: rental.id } });
    assert.equal(storedRental.checkedOutAt, null, "order cancellation must not end the rental");
    assert.equal(storedRental.amount, null);
    assert.equal(storedRental.roomChargeOrderId, order.id);
    const storedShift = await db.cashierShift.findUniqueOrThrow({ where: { id: base.shift.id } });
    assert.equal(storedShift.closedAt, null);
  });

  await context.test("refuses order cancellation when any succeeded collection exists on the order or its charges", async () => {
    const direct = await seedOrder(db, { shiftId: base.shift.id, totalAmount: 50_000 });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 50_000,
      allocations: [{ orderId: direct.id, amount: 50_000 }],
    });
    const directCancel = await requestJson(
      server,
      "POST",
      orderCancelPath(direct.id),
      cashier.cookie,
      { reason: "Has direct collection" },
    );
    assert.equal(directCancel.status, 409);
    assert.equal(directCancel.body.error.code, "ORDER_HAS_COLLECTIONS");
    assert.equal((await db.order.findUniqueOrThrow({ where: { id: direct.id } })).status, "OPEN");
    assert.equal((await orderUpdatedAudits(direct.id)).length, 0);

    const viaSurcharge = await seedOrder(db, { shiftId: base.shift.id, totalAmount: 20_000 });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: viaSurcharge.id,
      amount: 20_000,
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 20_000,
      allocations: [{ eventSurchargeId: surcharge.id, amount: 20_000 }],
    });
    const surchargeCancel = await requestJson(
      server,
      "POST",
      orderCancelPath(viaSurcharge.id),
      cashier.cookie,
      { reason: "Surcharge collected" },
    );
    assert.equal(surchargeCancel.status, 409);
    assert.equal(surchargeCancel.body.error.code, "ORDER_HAS_COLLECTIONS");
    assert.equal(
      (await db.order.findUniqueOrThrow({ where: { id: viaSurcharge.id } })).status,
      "OPEN",
    );

    const paidWithoutCollection = await seedOrder(db, {
      shiftId: base.shift.id,
      status: "PAID",
      totalAmount: 0,
    });
    const paidCancel = await requestJson(
      server,
      "POST",
      orderCancelPath(paidWithoutCollection.id),
      cashier.cookie,
      { reason: "Already paid state" },
    );
    assert.equal(paidCancel.status, 409);
    assert.equal(paidCancel.body.error.code, "ORDER_NOT_OPEN");
  });

  await context.test("enforces sales.manage and refuses item cancellation on a cancelled order", async () => {
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      status: "CANCELLED",
      totalAmount: 25_000,
    });
    const line = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const deniedCancel = await requestJson(
      server,
      "POST",
      orderCancelPath(order.id),
      floor.cookie,
      { reason: "No permission" },
    );
    assert.equal(deniedCancel.status, 403);
    assert.equal(deniedCancel.body.error.code, "FORBIDDEN");
    const deniedItem = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      floor.cookie,
      { quantity: 1, reason: "No permission" },
    );
    assert.equal(deniedItem.status, 403);
    assert.equal(deniedItem.body.error.code, "FORBIDDEN");
    const onCancelled = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { quantity: 1, reason: "Already cancelled" },
    );
    assert.equal(onCancelled.status, 409);
    assert.equal(onCancelled.body.error.code, "ORDER_CANCELLED");
    const stored = await db.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    assert.equal(stored.cancelledQuantity, 0);
  });

  await context.test("serializes concurrent item cancellations so quantities never exceed the remainder", async () => {
    const { order, line } = await seedOrderLine(db, {
      shiftId: base.shift.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 30_000,
    });
    const [first, second] = await Promise.all([
      requestJson(server, "POST", itemCancellationPath(order.id, line.id), cashier.cookie, {
        quantity: 2,
        reason: "Concurrent one",
        requestKey: "concurrent-1",
      }),
      requestJson(server, "POST", itemCancellationPath(order.id, line.id), cashier.cookie, {
        quantity: 2,
        reason: "Concurrent two",
        requestKey: "concurrent-2",
      }),
    ]);
    const statuses = [first.status, second.status].sort((left, right) => left - right);
    assert.deepEqual(statuses, [201, 409]);
    const failed = first.status === 409 ? first : second;
    assert.equal(failed.body.error.code, "ITEM_CANCEL_EXCEEDS_REMAINING");
    const stored = await db.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    assert.equal(stored.cancelledQuantity, 2);
    assert.equal(await db.itemCancellationRequest.count({ where: { orderItemId: line.id } }), 1);
    const storedOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(storedOrder.totalAmount, 0);
  });

  await context.test("cancelling collected items creates oldest-first refund requests only for attributable excess and replays without duplicates", async () => {
    // Partial collection covered by remaining uncancelled items -> no refund request.
    const coveredOrder = await seedOrder(db, {
      shiftId: base.shift.id,
      totalAmount: 100_000,
    });
    const coveredLine = await seedOrderItem(db, {
      orderId: coveredOrder.id,
      menuItemId: base.menuItem.id,
      quantity: 4,
      unitPrice: 25_000,
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 50_000,
      allocations: [{ orderId: coveredOrder.id, amount: 50_000 }],
    });
    const coveredCancel = await requestJson(
      server,
      "POST",
      itemCancellationPath(coveredOrder.id, coveredLine.id),
      cashier.cookie,
      { quantity: 1, reason: "Still covered", requestKey: "collected-covered-1" },
    );
    assert.equal(coveredCancel.status, 201);
    const coveredResult = itemCancellationOutput.parse(coveredCancel.body);
    assert.deepEqual(coveredResult.refundRequests, []);
    assert.equal(coveredResult.order.itemsAmount, 75_000);

    // Surcharge collection on same order does not trigger item-cancellation refund.
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: coveredOrder.id,
      amount: 30_000,
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 30_000,
      allocations: [{ eventSurchargeId: surcharge.id, amount: 30_000 }],
    });
    const stillCoveredCancel = await requestJson(
      server,
      "POST",
      itemCancellationPath(coveredOrder.id, coveredLine.id),
      cashier.cookie,
      { quantity: 1, reason: "Surcharge ignored", requestKey: "collected-covered-2" },
    );
    assert.equal(stillCoveredCancel.status, 201);
    assert.deepEqual(itemCancellationOutput.parse(stillCoveredCancel.body).refundRequests, []);

    // Next cancel pushes itemsAmount from 50,000 -> 25,000 against 50,000 collected -> 25,000 excess.
    const splitOrder = await seedOrder(db, {
      shiftId: base.shift.id,
      status: "PAID",
      totalAmount: 100_000,
    });
    const splitLine = await seedOrderItem(db, {
      orderId: splitOrder.id,
      menuItemId: base.menuItem.id,
      quantity: 4,
      unitPrice: 25_000,
    });
    const olderTx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 40_000,
      allocations: [{ orderId: splitOrder.id, amount: 40_000 }],
    });
    await db.paymentTransaction.update({
      where: { id: olderTx.id },
      data: { createdAt: addHours(POS_NOON, -2) },
    });
    const newerTx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 60_000,
      allocations: [{ orderId: splitOrder.id, amount: 60_000 }],
    });
    await db.paymentTransaction.update({
      where: { id: newerTx.id },
      data: { createdAt: addHours(POS_NOON, -1) },
    });
    const olderAllocId = olderTx.paymentAllocations[0]!.id;
    const newerAllocId = newerTx.paymentAllocations[0]!.id;

    const splitCancelBody = {
      quantity: 2,
      reason: "Out of beans",
      requestKey: "collected-split-1",
    };
    const splitCancel = await requestJson(
      server,
      "POST",
      itemCancellationPath(splitOrder.id, splitLine.id),
      cashier.cookie,
      splitCancelBody,
    );
    assert.equal(splitCancel.status, 201);
    const splitResult = itemCancellationOutput.parse(splitCancel.body);
    assert.equal(splitResult.order.itemsAmount, 50_000);
    assert.equal(splitResult.refundRequests.length, 2);
    const [firstRefund, secondRefund] = splitResult.refundRequests;
    assert.ok(firstRefund && secondRefund);
    assert.equal(firstRefund.allocationId, olderAllocId);
    assert.equal(firstRefund.amount, 40_000);
    assert.equal(firstRefund.status, "PENDING_APPROVAL");
    assert.equal(firstRefund.requestedById, staff.cashier.id);
    assert.deepEqual(firstRefund.returnedItems, [{ orderItemId: splitLine.id, quantity: 2 }]);
    assert.equal(secondRefund.allocationId, newerAllocId);
    assert.equal(secondRefund.amount, 10_000);
    assert.equal(secondRefund.status, "PENDING_APPROVAL");
    assert.equal(secondRefund.requestedById, staff.cashier.id);
    assert.deepEqual(secondRefund.returnedItems, []);

    // Original collection ledger must remain completely untouched.
    const storedOlder = await db.paymentAllocation.findUniqueOrThrow({ where: { id: olderAllocId } });
    const storedNewer = await db.paymentAllocation.findUniqueOrThrow({ where: { id: newerAllocId } });
    assert.equal(storedOlder.amount, 40_000);
    assert.equal(storedNewer.amount, 60_000);
    assert.equal((await refundAudits("REFUND_REQUESTED", firstRefund.id)).length, 1);
    assert.equal((await refundAudits("REFUND_REQUESTED", secondRefund.id)).length, 1);

    // Replay returns the exact same auto-created refundRequests with no duplicates.
    const replay = await requestJson(
      server,
      "POST",
      itemCancellationPath(splitOrder.id, splitLine.id),
      cashier.cookie,
      splitCancelBody,
    );
    assert.equal(replay.status, 200);
    const replayResult = itemCancellationOutput.parse(replay.body);
    assert.equal(replayResult.replayed, true);
    assert.deepEqual(
      replayResult.refundRequests.map((item) => item.id),
      [firstRefund.id, secondRefund.id],
    );
    assert.equal(
      await db.refundRequest.count({ where: { allocationId: { in: [olderAllocId, newerAllocId] } } }),
      2,
    );

    // Legacy over-collection caps refund at cancelledQty * unitPrice.
    const overOrder = await seedOrder(db, {
      shiftId: base.shift.id,
      status: "PAID",
      totalAmount: 75_000,
    });
    const overLine = await seedOrderItem(db, {
      orderId: overOrder.id,
      menuItemId: base.menuItem.id,
      quantity: 3,
      unitPrice: 25_000,
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 100_000,
      allocations: [{ orderId: overOrder.id, amount: 100_000 }],
    });
    const cappedCancel = await requestJson(
      server,
      "POST",
      itemCancellationPath(overOrder.id, overLine.id),
      cashier.cookie,
      { quantity: 1, reason: "Legacy excess cap", requestKey: "collected-cap-1" },
    );
    assert.equal(cappedCancel.status, 201);
    const cappedResult = itemCancellationOutput.parse(cappedCancel.body);
    assert.equal(cappedResult.refundRequests.length, 1);
    assert.equal(cappedResult.refundRequests[0]!.amount, 25_000);
  });

  await context.test("manual refund requests validate source, idempotency, balance, permissions, and evidence views", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id, status: "PAID", totalAmount: 100_000 });
    const line = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 30_000,
    });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: order.id,
      amount: 40_000,
    });
    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
      checkedOutAt: addHours(POS_NOON, 1),
      amount: 50_000,
      roomChargeOrderId: order.id,
    });
    const pendingTx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 20_000,
      status: "PENDING",
      allocations: [{ orderId: order.id, amount: 20_000 }],
    });
    const succeededTx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 150_000,
      allocations: [
        { orderId: order.id, amount: 60_000 },
        { eventSurchargeId: surcharge.id, amount: 40_000 },
        { roomRentalId: rental.id, amount: 50_000 },
      ],
    });
    const itemAlloc = succeededTx.paymentAllocations.find((row) => row.orderId === order.id)!;
    const surchargeAlloc = succeededTx.paymentAllocations.find((row) => row.eventSurchargeId === surcharge.id)!;
    const rentalAlloc = succeededTx.paymentAllocations.find((row) => row.roomRentalId === rental.id)!;

    // Pending collection rejected.
    const unconfirmed = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: pendingTx.paymentAllocations[0]!.id,
      amount: 10_000,
      reason: "Pending collection",
    });
    assert.equal(unconfirmed.status, 409);
    assert.equal(unconfirmed.body.error.code, "TRANSACTION_NOT_CONFIRMED");

    // returnedItems rejected on non-ORDER_ITEMS allocation.
    const badSourceItems = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: surchargeAlloc.id,
      amount: 10_000,
      reason: "Invalid returned items",
      returnedItems: [{ orderItemId: line.id, quantity: 1 }],
    });
    assert.equal(badSourceItems.status, 400);
    assert.equal(badSourceItems.body.error.code, "INVALID_INPUT");

    // returnedItems over ordered quantity rejected.
    const badItemQty = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: itemAlloc.id,
      amount: 10_000,
      reason: "Too many returned",
      returnedItems: [{ orderItemId: line.id, quantity: 3 }],
    });
    assert.equal(badItemQty.status, 400);
    assert.equal(badItemQty.body.error.code, "INVALID_INPUT");

    // Create item refund with idempotency key.
    const createBody = {
      allocationId: itemAlloc.id,
      amount: 30_000,
      reason: "  Returned one item  ",
      returnedItems: [{ orderItemId: line.id, quantity: 1 }],
      requestKey: "manual-refund-1",
    };
    const created = await requestJson(server, "POST", refundsPath, requester.cookie, createBody);
    assert.equal(created.status, 201);
    const createdDto = createRefundRequestOutput.parse(created.body);
    assert.equal(createdDto.replayed, false);
    assert.equal(createdDto.status, "PENDING_APPROVAL");
    assert.equal(createdDto.reason, "Returned one item");
    assert.equal(createdDto.targetSource.kind, "ORDER_ITEMS");
    assert.equal(createdDto.targetSource.orderId, order.id);
    assert.equal(createdDto.originalCollection.transactionId, succeededTx.id);
    assert.equal(createdDto.originalCollection.method, "BANK_TRANSFER");
    assert.equal(createdDto.balance.allocationAmount, 60_000);
    assert.equal(createdDto.balance.completedRefundAmount, 0);
    assert.equal(createdDto.balance.reservedRefundAmount, 30_000);
    assert.equal(createdDto.balance.refundableAmount, 30_000);
    assert.equal(createdDto.requestedBy?.id, refundStaff.requester.id);
    assert.equal((await refundAudits("REFUND_REQUESTED", createdDto.id)).length, 1);

    // Replay returns 200 without double-reserving.
    const replay = await requestJson(server, "POST", refundsPath, requester.cookie, createBody);
    assert.equal(replay.status, 200);
    const replayDto = createRefundRequestOutput.parse(replay.body);
    assert.equal(replayDto.replayed, true);
    assert.equal(replayDto.id, createdDto.id);
    assert.equal(replayDto.balance.reservedRefundAmount, 30_000);

    // Mismatched key payload -> 409 REFUND_REQUEST_CONFLICT.
    const mismatch = await requestJson(server, "POST", refundsPath, requester.cookie, {
      ...createBody,
      amount: 20_000,
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.error.code, "REFUND_REQUEST_CONFLICT");

    // Over-limit refused.
    const overLimit = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: itemAlloc.id,
      amount: 30_001,
      reason: "Too much",
    });
    assert.equal(overLimit.status, 409);
    assert.equal(overLimit.body.error.code, "REFUND_EXCEEDS_BALANCE");

    // Surcharge and room-rental requests succeed and appear with their source kind.
    const surchargeRefund = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: surchargeAlloc.id,
      amount: 15_000,
      reason: "Event adjustment",
    });
    assert.equal(surchargeRefund.status, 201);
    assert.equal(createRefundRequestOutput.parse(surchargeRefund.body).targetSource.kind, "EVENT_SURCHARGE");

    const rentalRefund = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: rentalAlloc.id,
      amount: 20_000,
      reason: "Room AC outage",
    });
    assert.equal(rentalRefund.status, 201);
    assert.equal(createRefundRequestOutput.parse(rentalRefund.body).targetSource.kind, "ROOM_RENTAL");

    // GET detail and filtered paginated list work for requester and approver.
    const detail = await requestJson(server, "GET", refundDetailPath(createdDto.id), approver.cookie);
    assert.equal(detail.status, 200);
    const detailDto = refundRequestDto.parse(detail.body);
    assert.equal(detailDto.id, createdDto.id);
    assert.equal(detailDto.balance.refundableAmount, 30_000);

    const list = await requestJson(
      server,
      "GET",
      `${refundsPath}?orderId=${order.id}&sourceKind=ROOM_RENTAL&page=1&pageSize=10`,
      approver.cookie,
    );
    assert.equal(list.status, 200);
    const listDto = refundRequestListOutput.parse(list.body);
    assert.equal(listDto.pagination.totalItems, 1);
    assert.equal(listDto.items[0]!.targetSource.roomRentalId, rental.id);

    const pastEnd = await requestJson(
      server,
      "GET",
      `${refundsPath}?orderId=${order.id}&page=9&pageSize=10`,
      requester.cookie,
    );
    assert.equal(pastEnd.status, 200);
    const pastEndDto = refundRequestListOutput.parse(pastEnd.body);
    assert.deepEqual(pastEndDto.items, []);
    assert.equal(pastEndDto.pagination.totalItems, 3);

    // Server-side permission enforcement: requester cannot approve or reject.
    const deniedApprove = await requestJson(
      server,
      "POST",
      refundApprovePath(createdDto.id),
      requester.cookie,
      { approvalBasis: "Unauthorized approval" },
    );
    assert.equal(deniedApprove.status, 403);
    assert.equal(deniedApprove.body.error.code, "FORBIDDEN");
    const deniedReject = await requestJson(
      server,
      "POST",
      refundRejectPath(createdDto.id),
      requester.cookie,
      { approvalBasis: "Unauthorized rejection" },
    );
    assert.equal(deniedReject.status, 403);
    assert.equal(deniedReject.body.error.code, "FORBIDDEN");
  });

  await context.test("approve and reject enforce finality and rejection frees holds for PENDING_APPROVAL and FAILED", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id, status: "PAID", totalAmount: 100_000 });
    const tx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 100_000,
      allocations: [{ orderId: order.id, amount: 100_000 }],
    });
    const allocId = tx.paymentAllocations[0]!.id;

    // Approve path + finality checks.
    const req1 = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 40_000,
        reason: "Approve me",
      })).body,
    );
    const approvedRes = await requestJson(server, "POST", refundApprovePath(req1.id), approver.cookie, {
      approvalBasis: "  Confirmed with manager  ",
    });
    assert.equal(approvedRes.status, 200);
    const approved = refundRequestDto.parse(approvedRes.body);
    assert.equal(approved.status, "APPROVED");
    assert.equal(approved.reviewer?.id, refundStaff.approver.id);
    assert.equal(approved.approvalBasis, "Confirmed with manager");
    assert.ok(approved.approvedAt !== null);
    assert.equal(approved.balance.reservedRefundAmount, 40_000);
    assert.equal(approved.balance.refundableAmount, 60_000);
    assert.equal((await refundAudits("REFUND_APPROVED", req1.id)).length, 1);

    const repeatApprove = await requestJson(server, "POST", refundApprovePath(req1.id), approver.cookie, {
      approvalBasis: "Second click",
    });
    assert.equal(repeatApprove.status, 409);
    assert.equal(repeatApprove.body.error.code, "REFUND_DECISION_FINAL");

    const rejectApproved = await requestJson(server, "POST", refundRejectPath(req1.id), approver.cookie, {
      approvalBasis: "Changed mind",
    });
    assert.equal(rejectApproved.status, 409);
    assert.equal(rejectApproved.body.error.code, "REFUND_DECISION_FINAL");

    // Reject PENDING_APPROVAL frees hold immediately.
    const req2 = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 60_000,
        reason: "Reject pending",
      })).body,
    );
    assert.equal(req2.balance.refundableAmount, 0);
    const rejectedPendingRes = await requestJson(server, "POST", refundRejectPath(req2.id), approver.cookie, {
      approvalBasis: "Duplicate claim",
    });
    assert.equal(rejectedPendingRes.status, 200);
    const rejectedPending = refundRequestDto.parse(rejectedPendingRes.body);
    assert.equal(rejectedPending.status, "REJECTED");
    assert.equal(rejectedPending.balance.reservedRefundAmount, 40_000);
    assert.equal(rejectedPending.balance.refundableAmount, 60_000);
    assert.equal((await refundAudits("REFUND_REJECTED", req2.id)).length, 1);

    const approveRejected = await requestJson(server, "POST", refundApprovePath(req2.id), approver.cookie, {
      approvalBasis: "Cannot revive",
    });
    assert.equal(approveRejected.status, 409);
    assert.equal(approveRejected.body.error.code, "REFUND_DECISION_FINAL");

    // Reject FAILED frees hold; approve FAILED is refused.
    const req3 = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 60_000,
        reason: "Bank payout rejected",
      })).body,
    );
    await db.refundRequest.update({
      where: { id: req3.id },
      data: { status: "FAILED" },
    });
    const approveFailed = await requestJson(server, "POST", refundApprovePath(req3.id), approver.cookie, {
      approvalBasis: "Try approve failed",
    });
    assert.equal(approveFailed.status, 409);
    assert.equal(approveFailed.body.error.code, "REFUND_DECISION_FINAL");

    const rejectFailedRes = await requestJson(server, "POST", refundRejectPath(req3.id), approver.cookie, {
      approvalBasis: "Release hold after definitive failure",
    });
    assert.equal(rejectFailedRes.status, 200);
    const rejectFailed = refundRequestDto.parse(rejectFailedRes.body);
    assert.equal(rejectFailed.status, "REJECTED");
    assert.equal(rejectFailed.balance.reservedRefundAmount, 40_000);
    assert.equal(rejectFailed.balance.refundableAmount, 60_000);
    assert.equal((await refundAudits("REFUND_REJECTED", req3.id)).length, 1);

    // COMPLETED is immutable against both approve and reject.
    const req4 = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 60_000,
        reason: "Completed refund",
      })).body,
    );
    await db.refundRequest.update({
      where: { id: req4.id },
      data: { status: "COMPLETED" },
    });
    for (const path of [refundApprovePath(req4.id), refundRejectPath(req4.id)]) {
      const immutable = await requestJson(server, "POST", path, approver.cookie, {
        approvalBasis: "Too late",
      });
      assert.equal(immutable.status, 409);
      assert.equal(immutable.body.error.code, "REFUND_DECISION_FINAL");
    }
  });

  await context.test("serializes concurrent refund requests so they cannot exceed the allocation's refundable balance", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id, status: "PAID", totalAmount: 100_000 });
    const tx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 100_000,
      allocations: [{ orderId: order.id, amount: 100_000 }],
    });
    const allocId = tx.paymentAllocations[0]!.id;

    const [first, second] = await Promise.all([
      requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 60_000,
        reason: "Concurrent refund A",
        requestKey: "concurrent-refund-a",
      }),
      requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 60_000,
        reason: "Concurrent refund B",
        requestKey: "concurrent-refund-b",
      }),
    ]);
    const statuses = [first.status, second.status].toSorted((left, right) => left - right);
    assert.deepEqual(statuses, [201, 409]);
    const rejected = first.status === 409 ? first : second;
    assert.equal(rejected.body.error.code, "REFUND_EXCEEDS_BALANCE");
    const persisted = await db.refundRequest.findMany({
      where: { allocationId: allocId },
      orderBy: { id: "asc" },
    });
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0]!.amount, 60_000);
    assert.equal(persisted[0]!.status, "PENDING_APPROVAL");
  });
});
