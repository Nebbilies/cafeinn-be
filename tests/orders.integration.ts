import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { isMysqlLockConflict } from "../src/database/mysql-lock-conflict.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { transaction } from "../src/database/transaction.ts";
import {
  openOrReuseRoomChargeOrder,
  recalculateOrderTotal,
} from "../src/modules/orders/orders.public.ts";
import {
  openOrderOutput,
  orderDto,
} from "../src/modules/orders/orders.schema.ts";
import {
  lockActiveRental,
  lockRental,
} from "../src/modules/rentals/rentals.public.ts";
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
  seedOrdersBase,
  seedOrderStaff,
  seedRental,
  seedRoom,
} from "./support/orders-fixture.ts";
import { ordersTestDatabaseUrl } from "./support/orders-test-database.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
process.env.DATABASE_URL = ordersTestDatabaseUrl(
  process.env.ORDERS_TEST_DATABASE_URL,
);

const db = getPrisma();

/** Proves the caller transaction still holds the row lock when a second session asks for it. */
function probeLockConflict(rentalId: number) {
  return transaction((other) =>
    other.$queryRaw`SELECT id FROM room_rentals WHERE id = ${rentalId} FOR UPDATE NOWAIT`,
  ).then(
    () => null,
    (error: unknown) => error,
  );
}

test("POS order foundation on isolated MySQL", async (context) => {
  context.after(disconnectDatabase);
  assert.equal(await db.employee.count(), 0, "Use a freshly migrated, empty test database");
  assert.equal(await db.order.count(), 0);
  const base = await seedOrdersBase(db);
  const secondRoom = await seedRoom(db, "P2", "POS room two");
  const http = await serve(createApp(), context);
  const staffAccounts = await seedOrderStaff(db);
  const viewer = await login(
    http,
    staffAccounts.cashier.username,
    ORDERS_STAFF_PASSWORD,
  );
  const floorViewer = await login(
    http,
    staffAccounts.floor.username,
    ORDERS_STAFF_PASSWORD,
  );

  await context.test("lockActiveRental reports a missing rental", async () => {
    await assert.rejects(transaction((tx) => lockActiveRental(tx, 9_999_999)), {
      code: "RENTAL_NOT_FOUND",
    });
  });

  await context.test("lockActiveRental locks the active rental row for the caller", async () => {
    const active = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
    });
    await transaction(async (tx) => {
      const locked = await lockActiveRental(tx, active.id);
      assert.equal(locked.id, active.id);
      assert.equal(locked.checkedOutAt, null);
      assert.deepEqual(locked.chainIds, [active.id]);
      const contention = await probeLockConflict(active.id);
      assert.ok(
        isMysqlLockConflict(contention),
        "the active rental row must stay locked for the caller transaction",
      );
    });
  });

  await context.test("a checked-out rental is readable but not serviceable", async () => {
    const closed = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
      checkedOutAt: addHours(POS_NOON, 1),
      amount: 50_000,
    });
    const rental = await transaction((tx) => lockRental(tx, closed.id));
    assert.equal(rental.checkedOutAt?.toISOString(), addHours(POS_NOON, 1).toISOString());
    await assert.rejects(transaction((tx) => lockActiveRental(tx, closed.id)), {
      code: "RENTAL_NOT_IN_USE",
    });
  });

  await context.test("a room transfer resolves both directions to the active rental", async () => {
    const transferredFrom = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
      checkedOutAt: addHours(POS_NOON, 1),
      amount: 50_000,
    });
    const transferredTo = await seedRental(db, {
      roomId: secondRoom.id,
      checkedInAt: addHours(POS_NOON, 1),
    });
    await db.auditLog.create({
      data: {
        action: "ROOM_MOVED",
        entityType: "RoomRental",
        entityKey: { id: transferredTo.id },
        details: { oldRentalId: transferredFrom.id, newRentalId: transferredTo.id },
      },
    });
    const chain = [transferredFrom.id, transferredTo.id];
    await transaction(async (tx) => {
      const fromOld = await lockActiveRental(tx, transferredFrom.id);
      assert.equal(fromOld.id, transferredTo.id);
      assert.deepEqual(fromOld.chainIds, chain);
      const fromCurrent = await lockActiveRental(tx, transferredTo.id);
      assert.equal(fromCurrent.id, transferredTo.id);
      assert.deepEqual(fromCurrent.chainIds, chain);
    });
  });

  await context.test("recalculateOrderTotal persists the three-source total", async () => {
    const chargeable = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
      checkedOutAt: addHours(POS_NOON, 2),
      amount: 60_000,
    });
    const unbilled = await seedRental(db, {
      roomId: secondRoom.id,
      checkedInAt: POS_NOON,
      checkedOutAt: addHours(POS_NOON, 2),
    });
    const unlinked = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: addHours(POS_NOON, 5),
      checkedOutAt: addHours(POS_NOON, 6),
      amount: 99_000,
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: chargeable.id,
    });
    await linkRentalToOrder(db, chargeable.id, order.id);
    await linkRentalToOrder(db, unbilled.id, order.id);
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 3,
      cancelledQuantity: 1,
      unitPrice: 25_000,
    });
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 10_000,
    });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: order.id,
      amount: 20_000,
    });
    const collection = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 150_000,
      allocations: [
        { orderId: order.id, amount: 80_000 },
        { eventSurchargeId: surcharge.id, amount: 20_000 },
        { roomRentalId: chargeable.id, amount: 50_000 },
      ],
    });
    await db.refundRequest.create({
      data: {
        allocationId: collection.paymentAllocations[0].id,
        amount: 30_000,
        status: "COMPLETED",
        reason: "POS test refund",
      },
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 10_000,
      status: "PENDING",
      allocations: [{ orderId: order.id, amount: 10_000 }],
    });

    const recalculated = await transaction((tx) =>
      recalculateOrderTotal(tx, order.id),
    );
    assert.deepEqual(recalculated, {
      orderId: order.id,
      status: "OPEN",
      itemsAmount: 70_000,
      surchargeAmount: 20_000,
      roomCharge: 60_000,
      totalAmount: 150_000,
      paidAmount: 120_000,
      dueAmount: 30_000,
    });
    const persisted = await db.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    assert.equal(persisted.totalAmount, 150_000);
    const untouched = await db.roomRental.findUniqueOrThrow({
      where: { id: unlinked.id },
    });
    assert.equal(untouched.roomChargeOrderId, null);

    await assert.rejects(transaction((tx) => recalculateOrderTotal(tx, 9_999_999)), {
      code: "ORDER_NOT_FOUND",
    });
  });

  await context.test("order idempotency keys reject a repeated scope and request key", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id });
    const request = {
      scope: "ORDER_TAKEAWAY_CREATE",
      requestKey: "request-0001",
      requestFingerprint: "a".repeat(64),
      orderId: order.id,
    };
    await db.orderIdempotencyKey.create({ data: request });
    await assert.rejects(db.orderIdempotencyKey.create({ data: request }), {
      code: "P2002",
    });

    const raced = await Promise.allSettled([
      db.orderIdempotencyKey.create({
        data: { ...request, requestKey: "request-0002" },
      }),
      db.orderIdempotencyKey.create({
        data: { ...request, requestKey: "request-0002" },
      }),
    ]);
    assert.equal(raced.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(raced.filter((result) => result.status === "rejected").length, 1);

    const otherScope = await db.orderIdempotencyKey.create({
      data: {
        scope: "ORDER_ITEM_ADD",
        requestKey: request.requestKey,
        requestFingerprint: "b".repeat(64),
      },
    });
    assert.equal(otherScope.orderId, null);
    assert.equal(await db.orderIdempotencyKey.count(), 3);
  });

  await context.test("openOrReuseRoomChargeOrder creates, links, and reuses one order", async () => {
    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: addHours(POS_NOON, 10),
      amount: 45_000,
    });
    const input = {
      rentalId: rental.id,
      createdInShiftId: base.shift.id,
      createdByEmployeeId: base.employee.id,
    };
    const created = await transaction((tx) => openOrReuseRoomChargeOrder(tx, input));
    assert.equal(created.status, "OPEN");
    assert.equal(created.roomCharge, 45_000);
    assert.equal(created.totalAmount, 45_000);
    const order = await db.order.findUniqueOrThrow({ where: { id: created.orderId } });
    assert.equal(order.serviceType, "STUDY_ROOM");
    assert.equal(order.roomRentalId, rental.id);
    const linked = await db.roomRental.findUniqueOrThrow({ where: { id: rental.id } });
    assert.equal(linked.roomChargeOrderId, created.orderId);
    const createdAudit = { action: "ORDER_CREATED" as const, entityKey: { path: "$.id", equals: created.orderId } };
    assert.equal(await db.auditLog.count({ where: createdAudit }), 1);

    const replay = await transaction((tx) => openOrReuseRoomChargeOrder(tx, input));
    assert.equal(replay.orderId, created.orderId);
    assert.equal(replay.totalAmount, 45_000);
    assert.equal(await db.auditLog.count({ where: createdAudit }), 1);

    const reuseRoom = await seedRoom(db, "P3", "POS room three");
    const reuseRental = await seedRental(db, {
      roomId: reuseRoom.id,
      checkedInAt: addHours(POS_NOON, 10),
      amount: 30_000,
    });
    const existing = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: reuseRental.id,
    });
    await seedOrderItem(db, {
      orderId: existing.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const reused = await transaction((tx) =>
      openOrReuseRoomChargeOrder(tx, { ...input, rentalId: reuseRental.id }),
    );
    assert.equal(reused.orderId, existing.id);
    assert.equal(reused.itemsAmount, 25_000);
    assert.equal(reused.roomCharge, 30_000);
    assert.equal(reused.totalAmount, 55_000);

    const paidRoom = await seedRoom(db, "P4", "POS room four");
    const paidRental = await seedRental(db, {
      roomId: paidRoom.id,
      checkedInAt: addHours(POS_NOON, 20),
      checkedOutAt: addHours(POS_NOON, 21),
      amount: 40_000,
    });
    const paidOrder = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: paidRental.id,
      status: "PAID",
      totalAmount: 40_000,
    });
    await linkRentalToOrder(db, paidRental.id, paidOrder.id);
    const closed = await transaction((tx) =>
      openOrReuseRoomChargeOrder(tx, { ...input, rentalId: paidRental.id }),
    );
    assert.equal(closed.orderId, paidOrder.id);
    assert.equal(closed.status, "PAID");
    assert.equal(closed.totalAmount, 40_000);
    const unchanged = await db.order.findUniqueOrThrow({ where: { id: paidOrder.id } });
    assert.equal(unchanged.totalAmount, 40_000);
  });

  await context.test("order detail reports the persisted three-source breakdown and line states", async () => {
    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: addHours(POS_NOON, 30),
      amount: 60_000,
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: rental.id,
      totalAmount: 175_000,
    });
    await linkRentalToOrder(db, rental.id, order.id);
    const pending = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 3,
      preparedQuantity: 2,
      unitPrice: 25_000,
      notes: "less ice",
    });
    const prepared = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      preparedQuantity: 2,
      unitPrice: 10_000,
    });
    const cancelled = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      cancelledQuantity: 1,
      unitPrice: 5_000,
    });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: order.id,
      amount: 20_000,
    });
    const collection = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 150_000,
      allocations: [
        { orderId: order.id, amount: 80_000 },
        { eventSurchargeId: surcharge.id, amount: 20_000 },
        { roomRentalId: rental.id, amount: 50_000 },
      ],
    });
    await db.refundRequest.create({
      data: {
        allocationId: collection.paymentAllocations[0].id,
        amount: 30_000,
        status: "COMPLETED",
        reason: "POS read refund",
      },
    });

    const response = await requestJson(
      http,
      "GET",
      `/api/v1/orders/${order.id}`,
      viewer.cookie,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const body = orderDto.parse(response.body);
    assert.equal(body.id, order.id);
    assert.equal(body.code, "DH" + String(order.id).padStart(3, "0"));
    assert.equal(body.serviceType, "STUDY_ROOM");
    assert.equal(body.status, "OPEN");
    assert.equal(body.diningTableId, null);
    assert.equal(body.roomRentalId, rental.id);
    assert.equal(body.createdInShiftId, base.shift.id);
    assert.equal(body.itemsAmount, 95_000);
    assert.equal(body.surchargeAmount, 20_000);
    assert.equal(body.roomCharge, 60_000);
    assert.equal(body.totalAmount, 175_000);
    assert.equal(body.paidAmount, 120_000);
    assert.equal(body.dueAmount, 55_000);
    assert.deepEqual(body.surcharges, [{ id: surcharge.id, amount: 20_000 }]);
    assert.deepEqual(body.roomCharges, [
      { rentalId: rental.id, roomId: base.room.id, amount: 60_000 },
    ]);
    assert.deepEqual(
      body.items.map((item) => item.id),
      [pending.id, prepared.id, cancelled.id],
    );

    const [pendingLine, preparedLine, cancelledLine] = body.items;
    assert.equal(pendingLine.menuItemName, "POS coffee");
    assert.equal(pendingLine.remainingQuantity, 1);
    assert.equal(pendingLine.status, "PENDING");
    assert.equal(pendingLine.lineTotal, 75_000);
    assert.equal(pendingLine.notes, "less ice");
    assert.equal(preparedLine.remainingQuantity, 0);
    assert.equal(preparedLine.status, "PREPARED");
    assert.equal(preparedLine.lineTotal, 20_000);
    assert.equal(cancelledLine.remainingQuantity, 0);
    assert.equal(cancelledLine.status, "CANCELLED");
    assert.equal(cancelledLine.lineTotal, 0);

    const persisted = await db.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    assert.equal(persisted.totalAmount, body.totalAmount);
  });

  await context.test("fee-only and room-only orders report empty items with their amounts", async () => {
    const rental = await seedRental(db, {
      roomId: secondRoom.id,
      checkedInAt: addHours(POS_NOON, 50),
      amount: 45_000,
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: rental.id,
    });
    await linkRentalToOrder(db, rental.id, order.id);
    await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: order.id,
      amount: 30_000,
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 25_000,
      allocations: [{ orderId: order.id, amount: 25_000 }],
    });

    const response = await requestJson(
      http,
      "GET",
      `/api/v1/orders/${order.id}`,
      viewer.cookie,
    );
    assert.equal(response.status, 200);
    const body = orderDto.parse(response.body);
    assert.deepEqual(body.items, []);
    assert.equal(body.itemsAmount, 0);
    assert.equal(body.surchargeAmount, 30_000);
    assert.equal(body.roomCharge, 45_000);
    assert.equal(body.totalAmount, 75_000);
    assert.equal(body.paidAmount, 25_000);
    assert.equal(body.dueAmount, 50_000);
  });

  await context.test("open lookup finds the table's open order and ignores closed ones", async () => {
    const table = await seedDiningTable(db, {
      areaId: base.area.id,
      code: "R91",
    });
    await seedOrder(db, {
      shiftId: base.shift.id,
      diningTableId: table.id,
      status: "PAID",
      totalAmount: 10_000,
    });
    const open = await seedOrder(db, {
      shiftId: base.shift.id,
      diningTableId: table.id,
    });
    await seedOrderItem(db, {
      orderId: open.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });

    const found = await requestJson(
      http,
      "GET",
      `/api/v1/orders/open?tableId=${table.id}`,
      viewer.cookie,
    );
    assert.equal(found.status, 200);
    const foundBody = openOrderOutput.parse(found.body);
    assert.equal(foundBody.order?.id, open.id);
    assert.equal(foundBody.order?.serviceType, "DINE_IN");
    assert.equal(foundBody.order?.diningTableId, table.id);
    assert.deepEqual(
      foundBody.order?.items.map((item) => item.lineTotal),
      [25_000],
    );

    await db.order.update({ where: { id: open.id }, data: { status: "PAID" } });
    const settled = await requestJson(
      http,
      "GET",
      `/api/v1/orders/open?tableId=${table.id}`,
      viewer.cookie,
    );
    assert.equal(settled.status, 200);
    assert.deepEqual(settled.body, { order: null });

    const cancelledTable = await seedDiningTable(db, {
      areaId: base.area.id,
      code: "R92",
    });
    await seedOrder(db, {
      shiftId: base.shift.id,
      diningTableId: cancelledTable.id,
      status: "CANCELLED",
    });
    const cancelled = await requestJson(
      http,
      "GET",
      `/api/v1/orders/open?tableId=${cancelledTable.id}`,
      viewer.cookie,
    );
    assert.deepEqual(cancelled.body, { order: null });
  });

  await context.test("open lookup follows a transferred rental chain", async () => {
    const chainFromRoom = await seedRoom(db, "P8", "POS chain one");
    const chainToRoom = await seedRoom(db, "P9", "POS chain two");
    const chainFrom = await seedRental(db, {
      roomId: chainFromRoom.id,
      checkedInAt: addHours(POS_NOON, 60),
      checkedOutAt: addHours(POS_NOON, 61),
      amount: 50_000,
    });
    const chainTo = await seedRental(db, {
      roomId: chainToRoom.id,
      checkedInAt: addHours(POS_NOON, 61),
    });
    await db.auditLog.create({
      data: {
        action: "ROOM_MOVED",
        entityType: "RoomRental",
        entityKey: { id: chainTo.id },
        details: { oldRentalId: chainFrom.id, newRentalId: chainTo.id },
      },
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: chainFrom.id,
    });
    await linkRentalToOrder(db, chainFrom.id, order.id);

    const lookups = await Promise.all(
      [chainFrom.id, chainTo.id].map((rentalId) =>
        requestJson(
          http,
          "GET",
          `/api/v1/orders/open?rentalId=${rentalId}`,
          viewer.cookie,
        ),
      ),
    );
    for (const lookup of lookups) {
      assert.equal(lookup.status, 200);
      assert.equal(openOrderOutput.parse(lookup.body).order?.id, order.id);
    }

    await db.order.update({ where: { id: order.id }, data: { status: "PAID" } });
    const settled = await requestJson(
      http,
      "GET",
      `/api/v1/orders/open?rentalId=${chainTo.id}`,
      viewer.cookie,
    );
    assert.deepEqual(settled.body, { order: null });
  });

  await context.test("order reads enforce session, grant, and order existence", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id });
    const path = `/api/v1/orders/${order.id}`;

    const anonymous = await requestJson(http, "GET", path);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error.code, "SESSION_REQUIRED");

    const forbidden = await requestJson(http, "GET", path, floorViewer.cookie);
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.error.code, "FORBIDDEN");

    const missing = await requestJson(
      http,
      "GET",
      "/api/v1/orders/9999999",
      viewer.cookie,
    );
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "ORDER_NOT_FOUND");
  });
});
