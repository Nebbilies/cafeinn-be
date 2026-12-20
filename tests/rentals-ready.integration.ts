import assert from "node:assert/strict";
import test from "node:test";
import { login, requestJson } from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import {
  linkRentalToOrder,
  RENTALS_STAFF_PASSWORD,
  seedCollection,
  seedOrder,
  seedOrderItem,
  seedRentalCatalog,
  seedRentalRecord,
  seedRentalRoom,
  seedRentalStaff,
} from "./support/rentals-fixture.ts";
import { roomsTestDatabaseUrl } from "./support/rooms-test-database.ts";

const url = roomsTestDatabaseUrl(process.env.ROOMS_TEST_DATABASE_URL);
process.env.DATABASE_URL = url;

const { createApp } = await import("../src/app.ts");
const { getPrisma } = await import("../src/database/prisma.ts");
const { transaction } = await import("../src/database/transaction.ts");
const { startWalkInRental } = await import(
  "../src/modules/rentals/rentals.check-in.service.ts"
);
const { moveRoomRental } = await import(
  "../src/modules/rentals/rentals.move.service.ts"
);
const { confirmRoomReady } = await import(
  "../src/modules/rentals/rentals.ready.service.ts"
);
const { loadRoomRentalDto } = await import(
  "../src/modules/rentals/rentals.service.ts"
);
const { findRoomAvailability } = await import(
  "../src/modules/rooms/rooms.public.ts"
);

function vn(time: string, date = "2026-12-20"): Date {
  return new Date(`${date}T${time}+07:00`);
}

test("manual room readiness confirmation on isolated MySQL", async (context) => {
  const db = getPrisma();
  context.after(async () => {
    await db.$disconnect();
  });

  const { sales, nonSales } = await seedRentalStaff(db);
  const { shift, menuItem } = await seedRentalCatalog(db, sales.id);
  const base = await serve(createApp(), context);
  const salesSession = await login(
    base,
    sales.username,
    RENTALS_STAFF_PASSWORD,
  );
  const nonSalesSession = await login(
    base,
    nonSales.username,
    RENTALS_STAFF_PASSWORD,
  );

  // 1. Authorization, missing rental, and IN_USE rejection over HTTP.
  const roomInUse = await seedRentalRoom(db, { code: "RD01" });
  const inUseRental = await seedRentalRecord(db, {
    roomId: roomInUse.id,
    contactName: "Active Guest",
    phone: "0900006001",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });

  const forbidden = await requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${inUseRental.id}/ready`,
    nonSalesSession.cookie,
  );
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, "FORBIDDEN");

  const missing = await requestJson(
    base,
    "POST",
    "/api/v1/room-rentals/999999/ready",
    salesSession.cookie,
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "RENTAL_NOT_FOUND");

  const inUse = await requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${inUseRental.id}/ready`,
    salesSession.cookie,
  );
  assert.equal(inUse.status, 409);
  assert.equal(inUse.body.error.code, "ROOM_NOT_READY_TO_CONFIRM");
  assert.deepEqual(inUse.body.error.readyBlockers, []);
  assert.equal(typeof inUse.body.error.message, "string");
  const unchangedInUse = await db.roomRental.findUniqueOrThrow({
    where: { id: inUseRental.id },
  });
  assert.equal(unchangedInUse.readyConfirmedAt, null);
  assert.equal(
    await db.auditLog.count({ where: { action: "ROOM_READY_CONFIRMED" } }),
    0,
  );

  // 2. CHECKED_OUT with no chain order is blocked by ORDER_UNPAID.
  const roomNoOrder = await seedRentalRoom(db, { code: "RD02" });
  const noOrderRental = await seedRentalRecord(db, {
    roomId: roomNoOrder.id,
    contactName: "No Order Guest",
    phone: "0900006002",
    checkedInAt: vn("12:00:00"),
    expectedCheckoutAt: vn("13:30:00"),
    checkedOutAt: vn("13:30:00"),
    amount: 120_000,
  });
  const noOrderReady = await requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${noOrderRental.id}/ready`,
    salesSession.cookie,
  );
  assert.equal(noOrderReady.status, 409);
  assert.equal(noOrderReady.body.error.code, "ROOM_NOT_READY_TO_CONFIRM");
  assert.deepEqual(noOrderReady.body.error.readyBlockers, ["ORDER_UNPAID"]);
  const unchangedNoOrder = await db.roomRental.findUniqueOrThrow({
    where: { id: noOrderRental.id },
  });
  assert.equal(unchangedNoOrder.readyConfirmedAt, null);

  // 3. Unpaid order with every item prepared still blocks with ORDER_UNPAID only.
  const roomUnpaid = await seedRentalRoom(db, { code: "RD03" });
  const unpaidRental = await seedRentalRecord(db, {
    roomId: roomUnpaid.id,
    contactName: "Unpaid Guest",
    phone: "0900006003",
    checkedInAt: vn("12:00:00"),
    expectedCheckoutAt: vn("13:30:00"),
    checkedOutAt: vn("13:30:00"),
    amount: 120_000,
  });
  const unpaidOrder = await seedOrder(db, {
    shiftId: shift.id,
    roomRentalId: unpaidRental.id,
    totalAmount: 130_000,
  });
  await linkRentalToOrder(db, unpaidRental.id, unpaidOrder.id);
  await seedOrderItem(db, {
    orderId: unpaidOrder.id,
    menuItemId: menuItem.id,
    quantity: 1,
    preparedQuantity: 1,
    cancelledQuantity: 0,
    unitPrice: 10_000,
  });
  const unpaidReady = await requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${unpaidRental.id}/ready`,
    salesSession.cookie,
  );
  assert.equal(unpaidReady.status, 409);
  assert.equal(unpaidReady.body.error.code, "ROOM_NOT_READY_TO_CONFIRM");
  assert.deepEqual(unpaidReady.body.error.readyBlockers, ["ORDER_UNPAID"]);

  // 4. A settled order with a pending item blocks with ITEMS_PENDING; once the
  // item is prepared, readiness succeeds, audits once, and is idempotent on retry.
  const roomPaid = await seedRentalRoom(db, { code: "RD04" });
  const paidRental = await seedRentalRecord(db, {
    roomId: roomPaid.id,
    contactName: "Paid Guest",
    phone: "0900006004",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("15:00:00"),
    checkedOutAt: vn("15:00:00"),
    amount: 80_000,
  });
  const paidOrder = await seedOrder(db, {
    shiftId: shift.id,
    roomRentalId: paidRental.id,
    status: "PAID",
    totalAmount: 100_000,
  });
  await linkRentalToOrder(db, paidRental.id, paidOrder.id);
  const pendingItem = await seedOrderItem(db, {
    orderId: paidOrder.id,
    menuItemId: menuItem.id,
    quantity: 2,
    preparedQuantity: 1,
    cancelledQuantity: 0,
    unitPrice: 10_000,
  });
  await seedCollection(db, {
    shiftId: shift.id,
    amount: 100_000,
    allocations: [{ orderId: paidOrder.id, amount: 100_000 }],
  });

  const pendingReady = await requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${paidRental.id}/ready`,
    salesSession.cookie,
  );
  assert.equal(pendingReady.status, 409);
  assert.equal(pendingReady.body.error.code, "ROOM_NOT_READY_TO_CONFIRM");
  assert.deepEqual(pendingReady.body.error.readyBlockers, ["ITEMS_PENDING"]);
  assert.equal(
    await db.auditLog.count({ where: { action: "ROOM_READY_CONFIRMED" } }),
    0,
  );

  await db.orderItem.update({
    where: { id: pendingItem.id },
    data: { preparedQuantity: 2 },
  });
  const confirmedAt = vn("15:10:00");
  const confirmed = await confirmRoomReady(
    salesSession.token,
    paidRental.id,
    confirmedAt,
  );
  assert.equal(confirmed.status, "COMPLETED");
  assert.equal(confirmed.endReason, "CHECKED_OUT");
  assert.equal(confirmed.checkedOutAt, vn("15:00:00").toISOString());
  assert.deepEqual(confirmed.readyBlockers, []);
  assert.deepEqual(confirmed.allowedActions, []);
  assert.deepEqual(confirmed.billing, {
    actualMinutes: 60,
    billableMinutes: 60,
    amount: 80_000,
  });

  const storedPaid = await db.roomRental.findUniqueOrThrow({
    where: { id: paidRental.id },
  });
  assert.equal(storedPaid.readyConfirmedAt?.toISOString(), confirmedAt.toISOString());
  const readyAudits = await db.auditLog.findMany({
    where: { action: "ROOM_READY_CONFIRMED", entityType: "RoomRental" },
    orderBy: { id: "asc" },
  });
  assert.equal(readyAudits.length, 1);
  const readyAudit = readyAudits[0];
  assert.ok(readyAudit);
  assert.equal(readyAudit.employeeId, sales.id);
  assert.deepEqual(readyAudit.entityKey, { id: paidRental.id });
  assert.deepEqual(readyAudit.details, {
    rentalId: paidRental.id,
    roomId: roomPaid.id,
    readyConfirmedAt: confirmedAt.toISOString(),
  });

  const retry = await confirmRoomReady(
    salesSession.token,
    paidRental.id,
    vn("15:20:00"),
  );
  assert.equal(retry.status, "COMPLETED");
  const storedAfterRetry = await db.roomRental.findUniqueOrThrow({
    where: { id: paidRental.id },
  });
  assert.equal(
    storedAfterRetry.readyConfirmedAt?.toISOString(),
    confirmedAt.toISOString(),
  );
  assert.equal(
    await db.auditLog.count({
      where: { action: "ROOM_READY_CONFIRMED", entityType: "RoomRental" },
    }),
    1,
  );

  // 5. A real transfer ends the source rental with MOVED, bypassing order
  // blockers while the open order stays attached to the destination rental.
  const roomSource = await seedRentalRoom(db, { code: "RD05", capacity: 4 });
  const roomTarget = await seedRentalRoom(db, { code: "RD06", capacity: 4 });
  const movingRental = await seedRentalRecord(db, {
    roomId: roomSource.id,
    contactName: "Moved Guest",
    phone: "0900006005",
    guestCount: 2,
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });
  const moved = await moveRoomRental(
    salesSession.token,
    movingRental.id,
    { roomId: roomTarget.id, reason: "Quiet room" },
    vn("14:20:00"),
  );
  const sharedOrderId = moved.to.order?.id;
  assert.ok(sharedOrderId);
  await seedOrderItem(db, {
    orderId: sharedOrderId,
    menuItemId: menuItem.id,
    quantity: 1,
    preparedQuantity: 0,
    cancelledQuantity: 0,
    unitPrice: 20_000,
  });
  const movedReady = await confirmRoomReady(
    salesSession.token,
    movingRental.id,
    vn("14:25:00"),
  );
  assert.equal(movedReady.status, "COMPLETED");
  assert.equal(movedReady.endReason, "MOVED");
  assert.deepEqual(movedReady.readyBlockers, []);
  assert.deepEqual(movedReady.allowedActions, []);

  const destinationAfter = await db.roomRental.findUniqueOrThrow({
    where: { id: moved.to.id },
  });
  assert.equal(destinationAfter.checkedOutAt, null);
  // Destination stays unlinked until charged on move or checkout so closing the earlier order cannot strand its charge.
  assert.equal(destinationAfter.roomChargeOrderId, null);
  const destinationView = await transaction((tx) =>
    loadRoomRentalDto(tx, moved.to.id, vn("14:26:00")),
  );
  assert.equal(destinationView.status, "IN_USE");
  assert.equal(destinationView.order?.id, sharedOrderId);
  assert.equal(destinationView.order?.itemsAmount, 20_000);

  // 6. AWAITING_READY disappears from room availability and a walk-in succeeds.
  const roomReuse = await seedRentalRoom(db, { code: "RD07", capacity: 4 });
  const previousRental = await seedRentalRecord(db, {
    roomId: roomReuse.id,
    contactName: "Previous Guest",
    phone: "0900006007",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
    checkedOutAt: vn("14:30:00"),
    amount: 80_000,
  });
  const previousOrder = await seedOrder(db, {
    shiftId: shift.id,
    roomRentalId: previousRental.id,
    status: "PAID",
    totalAmount: 80_000,
  });
  await linkRentalToOrder(db, previousRental.id, previousOrder.id);
  await seedCollection(db, {
    shiftId: shift.id,
    amount: 80_000,
    allocations: [{ orderId: previousOrder.id, amount: 80_000 }],
  });

  const availabilityQuery = {
    interval: { start: vn("14:45:00"), end: vn("15:00:00") },
    guestCount: 1,
    roomId: roomReuse.id,
    includeContacts: true as const,
    now: vn("14:45:00"),
  };
  const beforeReady = await transaction((tx) =>
    findRoomAvailability(tx, availabilityQuery),
  );
  const beforeBusy = beforeReady[0]?.busyIntervals ?? [];
  assert.equal(beforeBusy.length, 1);
  assert.equal(beforeBusy[0]?.rentalId, previousRental.id);
  assert.equal(beforeBusy[0]?.status, "AWAITING_READY");

  await confirmRoomReady(
    salesSession.token,
    previousRental.id,
    vn("14:50:00"),
  );
  const afterReady = await transaction((tx) =>
    findRoomAvailability(tx, availabilityQuery),
  );
  assert.deepEqual(afterReady[0]?.busyIntervals ?? [], []);

  const walkIn = await startWalkInRental(
    salesSession.token,
    {
      roomId: roomReuse.id,
      expectedCheckoutAt: vn("16:00:00").toISOString(),
      contactName: "Next Guest",
      phone: "0900006008",
      guestCount: 2,
    },
    vn("14:55:00"),
  );
  assert.equal(walkIn.status, "IN_USE");
  assert.equal(walkIn.room.id, roomReuse.id);
  assert.equal(walkIn.order, null);
});
