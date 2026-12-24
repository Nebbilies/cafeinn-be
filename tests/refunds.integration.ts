import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import {
  itemCancellationOutput,
  orderCancellationOutput,
} from "../src/modules/refunds/refunds.schema.ts";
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
const itemCancellationPath = (orderId: number, itemId: number) =>
  `${ordersPath}/${orderId}/items/${itemId}/cancellations`;
const orderCancelPath = (orderId: number) => `${ordersPath}/${orderId}/cancel`;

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
  const server = await serve(createApp(), context);
  const cashier = await login(server, "orders-cashier", ORDERS_STAFF_PASSWORD);
  const floor = await login(server, "orders-floor", ORDERS_STAFF_PASSWORD);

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
});
