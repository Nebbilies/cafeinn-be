import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/common/api-error.ts";
import { MAX_UNSIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import type { PrismaClient } from "../src/generated/prisma/client.ts";
import type { RentalBilling } from "../src/modules/rentals/rentals.billing.ts";
import type { RoomRentalDto } from "../src/modules/rentals/rentals.schema.ts";
import { roomsTestDatabaseUrl } from "./support/rooms-test-database.ts";
import { login, requestJson } from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import { withClosedShift } from "./support/orders-fixture.ts";
import {
  RENTALS_STAFF_PASSWORD,
  linkRentalToOrder,
  seedCollection,
  seedOrder,
  seedOrderItem,
  seedRentalCatalog,
  seedRentalRecord,
  seedRentalRoom,
  seedRentalStaff,
} from "./support/rentals-fixture.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const url = roomsTestDatabaseUrl(process.env.ROOMS_TEST_DATABASE_URL);
process.env.DATABASE_URL = url;

const { createApp } = await import("../src/app.ts");
const { getPrisma } = await import("../src/database/prisma.ts");
const { checkOutRoomRental, readCheckoutPreview } = await import(
  "../src/modules/rentals/rentals.checkout.service.ts"
);
const { moveRoomRental } = await import(
  "../src/modules/rentals/rentals.move.service.ts"
);
const { confirmRoomReady } = await import(
  "../src/modules/rentals/rentals.ready.service.ts"
);

function vn(time: string, date = "2026-12-20"): Date {
  return new Date(`${date}T${time}+07:00`);
}

async function expectApiError(
  run: Promise<unknown>,
  status: number,
  code: string,
): Promise<void> {
  await assert.rejects(
    run,
    (error: unknown) =>
      error instanceof ApiError && error.status === status && error.code === code,
    `${status} ${code}`,
  );
}

async function checkoutAuditsFor(db: PrismaClient, rentalId: number) {
  const rows = await db.auditLog.findMany({
    where: { action: "ROOM_CHECKED_OUT", entityType: "RoomRental" },
    orderBy: { id: "asc" },
  });
  return rows.filter(
    (row) => (row.entityKey as { id?: number } | null)?.id === rentalId,
  );
}

/** Asserts the stored-result shape one completed check-out returns. */
function expectCheckedOut(
  rental: RoomRentalDto,
  expected: { at: Date; billing: RentalBilling },
): void {
  assert.equal(rental.status, "CHECKED_OUT");
  assert.equal(rental.endReason, "CHECKED_OUT");
  assert.equal(rental.checkedOutAt, expected.at.toISOString());
  assert.deepEqual(rental.billing, expected.billing);
  assert.deepEqual(rental.readyBlockers, ["ORDER_UNPAID"]);
  assert.deepEqual(rental.allowedActions, ["CHECK_OUT"]);
  assert.ok(rental.order, "check-out links a room-charge order");
  assert.equal(rental.order.status, "OPEN");
  assert.equal(rental.order.roomCharge, expected.billing.amount);
  assert.equal(rental.order.paidAmount, 0);
  assert.equal(rental.order.total, expected.billing.amount);
}

test("checkout preview and idempotent charging across billing, transfer, shift, and replay cases", async (context) => {
  const db = getPrisma();
  context.after(async () => {
    await db.$disconnect();
  });

  const { sales, nonSales } = await seedRentalStaff(db);
  const { shift, menuItem } = await seedRentalCatalog(db, sales.id);

  const roomFor = (code: string) =>
    seedRentalRoom(db, { code, capacity: 4, hourlyRate: 80_000, minimumDurationMinutes: 60 });

  const roomBelowMin = await roomFor("CO01");
  const roomExact = await roomFor("CO02");
  const roomPartial = await roomFor("CO03");
  const roomOverstay = await roomFor("CO04");
  const roomTransferFrom = await seedRentalRoom(db, {
    code: "CO05",
    capacity: 4,
    hourlyRate: 80_000,
    minimumDurationMinutes: 60,
  });
  const roomTransferTo = await seedRentalRoom(db, {
    code: "CO06",
    capacity: 4,
    hourlyRate: 60_000,
    minimumDurationMinutes: 60,
  });
  const roomReuseOrder = await roomFor("CO07");
  const roomShiftRequired = await roomFor("CO08");
  const roomInvalidClock = await roomFor("CO09");
  const roomHttp = await roomFor("CO10");

  const base = await serve(createApp(), context);
  const salesSession = await login(base, sales.username, RENTALS_STAFF_PASSWORD);
  const nonSalesSession = await login(base, nonSales.username, RENTALS_STAFF_PASSWORD);

  const belowMin = await seedRentalRecord(db, {
    roomId: roomBelowMin.id,
    contactName: "Below Minimum",
    phone: "0900007001",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });

  // 1. Authorization, missing rentals, and a read-only preview that opens no order.
  const forbiddenPreview = await requestJson(
    base,
    "GET",
    `/api/v1/room-rentals/${belowMin.id}/checkout-preview`,
    nonSalesSession.cookie,
  );
  assert.equal(forbiddenPreview.status, 403);
  assert.equal(forbiddenPreview.body.error.code, "FORBIDDEN");

  const forbiddenCheckout = await requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${belowMin.id}/check-out`,
    nonSalesSession.cookie,
  );
  assert.equal(forbiddenCheckout.status, 403);
  assert.equal(forbiddenCheckout.body.error.code, "FORBIDDEN");

  const missingPreview = await requestJson(
    base,
    "GET",
    "/api/v1/room-rentals/999999/checkout-preview",
    salesSession.cookie,
  );
  assert.equal(missingPreview.status, 404);
  assert.equal(missingPreview.body.error.code, "RENTAL_NOT_FOUND");

  const missingCheckout = await requestJson(
    base,
    "POST",
    "/api/v1/room-rentals/999999/check-out",
    salesSession.cookie,
  );
  assert.equal(missingCheckout.status, 404);
  assert.equal(missingCheckout.body.error.code, "RENTAL_NOT_FOUND");

  const firstPreview = await readCheckoutPreview(
    salesSession.token,
    belowMin.id,
    vn("14:40:00"),
  );
  assert.deepEqual(firstPreview, {
    at: vn("14:40:00").toISOString(),
    actualMinutes: 40,
    billableMinutes: 60,
    roomCharge: 80_000,
    itemsAmount: 0,
    total: 80_000,
  });
  assert.equal(await db.order.count(), 0, "preview opens no order");
  assert.equal(await db.auditLog.count({ where: { action: "ROOM_CHECKED_OUT" } }), 0);
  const previewRow = await db.roomRental.findUniqueOrThrow({ where: { id: belowMin.id } });
  assert.equal(previewRow.checkedOutAt, null);
  assert.equal(previewRow.amount, null);

  // 2. Billing matrix: below minimum, exact block, partial block, and overstay.
  const belowMinOut = await checkOutRoomRental(
    salesSession.token,
    belowMin.id,
    vn("14:40:00"),
  );
  expectCheckedOut(belowMinOut, {
    at: vn("14:40:00"),
    billing: { actualMinutes: 40, billableMinutes: 60, amount: 80_000 },
  });

  const exact = await seedRentalRecord(db, {
    roomId: roomExact.id,
    contactName: "Exact Block",
    phone: "0900007002",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });
  const exactOut = await checkOutRoomRental(salesSession.token, exact.id, vn("15:30:00"));
  expectCheckedOut(exactOut, {
    at: vn("15:30:00"),
    billing: { actualMinutes: 90, billableMinutes: 90, amount: 120_000 },
  });

  const partial = await seedRentalRecord(db, {
    roomId: roomPartial.id,
    contactName: "Partial Block",
    phone: "0900007003",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });
  const partialOut = await checkOutRoomRental(
    salesSession.token,
    partial.id,
    vn("15:01:00"),
  );
  expectCheckedOut(partialOut, {
    at: vn("15:01:00"),
    billing: { actualMinutes: 61, billableMinutes: 75, amount: 100_000 },
  });

  const overstay = await seedRentalRecord(db, {
    roomId: roomOverstay.id,
    contactName: "Overstay",
    phone: "0900007004",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("15:00:00"),
  });
  const overstayOut = await checkOutRoomRental(
    salesSession.token,
    overstay.id,
    vn("16:05:00"),
  );
  expectCheckedOut(overstayOut, {
    at: vn("16:05:00"),
    billing: { actualMinutes: 125, billableMinutes: 135, amount: 180_000 },
  });
  assert.equal(overstayOut.expectedCheckoutAt, vn("15:00:00").toISOString());

  const checkedOut = [
    { rental: belowMinOut, amount: 80_000 },
    { rental: exactOut, amount: 120_000 },
    { rental: partialOut, amount: 100_000 },
    { rental: overstayOut, amount: 180_000 },
  ];
  await Promise.all(
    checkedOut.map(async ({ rental, amount }) => {
      const row = await db.roomRental.findUniqueOrThrow({ where: { id: rental.id } });
      assert.equal(row.amount, amount, `stored amount for rental ${rental.id}`);
      assert.equal(row.readyConfirmedAt, null, "check-out never confirms the room ready");
      const audits = await checkoutAuditsFor(db, rental.id);
      assert.equal(audits.length, 1);
      assert.deepEqual(audits[0]?.details, { amount, orderId: rental.order?.id });
      const storedOrder = await db.order.findUniqueOrThrow({ where: { id: rental.order!.id } });
      assert.equal(storedOrder.status, "OPEN", "check-out never pays the order");
      assert.equal(storedOrder.totalAmount, amount);
    }),
  );

  // 3. Preview of a checked-out rental answers RENTAL_NOT_IN_USE.
  await expectApiError(
    readCheckoutPreview(salesSession.token, belowMin.id, vn("14:45:00")),
    409,
    "RENTAL_NOT_IN_USE",
  );

  // 4. Post-transfer checkout carries the earlier charge and the order's items once.
  const transferFrom = await seedRentalRecord(db, {
    roomId: roomTransferFrom.id,
    contactName: "Transfer Checkout",
    phone: "0900007005",
    guestCount: 3,
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });
  const moved = await moveRoomRental(
    salesSession.token,
    transferFrom.id,
    { roomId: roomTransferTo.id },
    vn("14:20:00"),
  );
  const sharedOrderId = moved.to.order?.id;
  assert.ok(sharedOrderId);
  await seedOrderItem(db, {
    orderId: sharedOrderId,
    menuItemId: menuItem.id,
    quantity: 1,
    unitPrice: 20_000,
  });
  await db.order.update({ where: { id: sharedOrderId }, data: { totalAmount: 60_000 } });

  const transferPreview = await readCheckoutPreview(
    salesSession.token,
    moved.to.id,
    vn("16:10:00"),
  );
  assert.deepEqual(transferPreview, {
    at: vn("16:10:00").toISOString(),
    actualMinutes: 110,
    billableMinutes: 120,
    roomCharge: 200_000,
    itemsAmount: 20_000,
    total: 220_000,
  });
  const afterPreviewOrder = await db.order.findUniqueOrThrow({ where: { id: sharedOrderId } });
  assert.equal(afterPreviewOrder.totalAmount, 60_000, "preview recalculates nothing");

  const transferOut = await checkOutRoomRental(
    salesSession.token,
    moved.to.id,
    vn("16:10:00"),
  );
  assert.equal(transferOut.status, "CHECKED_OUT");
  assert.equal(transferOut.endReason, "CHECKED_OUT");
  assert.equal(transferOut.checkedOutAt, vn("16:10:00").toISOString());
  assert.deepEqual(transferOut.billing, {
    actualMinutes: 110,
    billableMinutes: 120,
    amount: 160_000,
  });
  assert.equal(transferOut.order?.id, sharedOrderId);
  assert.equal(transferOut.order?.status, "OPEN");
  assert.equal(transferOut.order?.roomCharge, 200_000);
  assert.equal(transferOut.order?.itemsAmount, 20_000);
  assert.equal(transferOut.order?.paidAmount, 0);
  assert.equal(transferOut.order?.total, 220_000);
  const carriedOrder = await db.order.findUniqueOrThrow({ where: { id: sharedOrderId } });
  assert.equal(carriedOrder.totalAmount, 220_000, "single-counted carryover plus items");
  assert.equal(await db.order.count(), 5, "one order per stay, no duplicate order");

  // 5. Replay on the moved-from rental returns its stored result without writing.
  const replay = await checkOutRoomRental(
    salesSession.token,
    transferFrom.id,
    vn("17:00:00"),
  );
  assert.equal(replay.status, "CHECKED_OUT");
  assert.equal(replay.endReason, "MOVED");
  assert.equal(replay.checkedOutAt, vn("14:20:00").toISOString());
  assert.deepEqual(replay.billing, {
    actualMinutes: 20,
    billableMinutes: 30,
    amount: 40_000,
  });
  assert.equal((await checkoutAuditsFor(db, transferFrom.id)).length, 0);
  const movedRow = await db.roomRental.findUniqueOrThrow({ where: { id: transferFrom.id } });
  assert.equal(movedRow.checkedOutAt?.toISOString(), vn("14:20:00").toISOString());

  // 6. Conditional shift: an existing open order is reused while the shift is closed.
  const reuseOrderRental = await seedRentalRecord(db, {
    roomId: roomReuseOrder.id,
    contactName: "Closed Shift Reuse",
    phone: "0900007006",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });
  const linkedOrder = await seedOrder(db, {
    shiftId: shift.id,
    roomRentalId: reuseOrderRental.id,
    totalAmount: 0,
  });
  await linkRentalToOrder(db, reuseOrderRental.id, linkedOrder.id);
  await withClosedShift(db, shift.id, async () => {
    const reuseOut = await checkOutRoomRental(
      salesSession.token,
      reuseOrderRental.id,
      vn("15:00:00"),
    );
    assert.equal(reuseOut.order?.id, linkedOrder.id);
    assert.equal(reuseOut.order?.roomCharge, 80_000);
    assert.equal(reuseOut.order?.total, 80_000);
  });
  const reuseOrderRow = await db.order.findUniqueOrThrow({ where: { id: linkedOrder.id } });
  assert.equal(reuseOrderRow.totalAmount, 80_000);

  // 7. Conditional shift: creating a new order with no open shift rolls everything back.
  const shiftRequired = await seedRentalRecord(db, {
    roomId: roomShiftRequired.id,
    contactName: "Closed Shift Blocked",
    phone: "0900007007",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });
  const ordersBefore = await db.order.count();
  await withClosedShift(db, shift.id, async () => {
    await expectApiError(
      checkOutRoomRental(salesSession.token, shiftRequired.id, vn("14:30:00")),
      409,
      "SHIFT_NOT_OPEN",
    );
  });
  assert.equal(await db.order.count(), ordersBefore);
  const shiftBlockedRow = await db.roomRental.findUniqueOrThrow({
    where: { id: shiftRequired.id },
  });
  assert.equal(shiftBlockedRow.checkedOutAt, null);
  assert.equal(shiftBlockedRow.amount, null);
  assert.equal((await checkoutAuditsFor(db, shiftRequired.id)).length, 0);

  // 8. Idempotent retry at a later instant keeps the first timestamp, amount, order, and audit.
  const orderCountBeforeRetry = await db.order.count();
  const retried = await checkOutRoomRental(
    salesSession.token,
    belowMin.id,
    vn("15:20:00"),
  );
  assert.equal(retried.checkedOutAt, vn("14:40:00").toISOString());
  assert.deepEqual(retried.billing, {
    actualMinutes: 40,
    billableMinutes: 60,
    amount: 80_000,
  });
  assert.equal(retried.order?.id, belowMinOut.order?.id);
  assert.equal(retried.order?.total, 80_000);
  assert.equal(await db.order.count(), orderCountBeforeRetry);
  assert.equal((await checkoutAuditsFor(db, belowMin.id)).length, 1);
  const retriedRow = await db.roomRental.findUniqueOrThrow({ where: { id: belowMin.id } });
  assert.equal(retriedRow.checkedOutAt?.toISOString(), vn("14:40:00").toISOString());
  assert.equal(retriedRow.amount, 80_000);

  // 9. CHECKOUT_FAILED at or before check-in, leaving no write behind.
  const invalidClock = await seedRentalRecord(db, {
    roomId: roomInvalidClock.id,
    contactName: "Too Early",
    phone: "0900007008",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });
  await expectApiError(
    checkOutRoomRental(salesSession.token, invalidClock.id, vn("14:00:00")),
    409,
    "CHECKOUT_FAILED",
  );
  await expectApiError(
    checkOutRoomRental(salesSession.token, invalidClock.id, vn("13:59:00")),
    409,
    "CHECKOUT_FAILED",
  );
  await expectApiError(
    readCheckoutPreview(salesSession.token, invalidClock.id, vn("13:59:00")),
    409,
    "CHECKOUT_FAILED",
  );
  const invalidClockRow = await db.roomRental.findUniqueOrThrow({
    where: { id: invalidClock.id },
  });
  assert.equal(invalidClockRow.checkedOutAt, null);
  assert.equal(invalidClockRow.amount, null);
  assert.equal(await db.order.count(), orderCountBeforeRetry);
  assert.equal((await checkoutAuditsFor(db, invalidClock.id)).length, 0);

  // 10. Real HTTP preview and check-out on the server clock.
  const httpNow = new Date();
  const httpRental = await seedRentalRecord(db, {
    roomId: roomHttp.id,
    contactName: "HTTP Checkout",
    phone: "0900007009",
    checkedInAt: new Date(httpNow.getTime() - 10 * 60_000),
    expectedCheckoutAt: new Date(httpNow.getTime() + 60 * 60_000),
  });
  const httpPreview = await requestJson(
    base,
    "GET",
    `/api/v1/room-rentals/${httpRental.id}/checkout-preview`,
    salesSession.cookie,
  );
  assert.equal(httpPreview.status, 200, JSON.stringify(httpPreview.body));
  assert.deepEqual(
    Object.keys(httpPreview.body).sort((left, right) => left.localeCompare(right)),
    ["actualMinutes", "at", "billableMinutes", "itemsAmount", "roomCharge", "total"],
  );
  assert.equal(httpPreview.body.billableMinutes, 60);

  const httpCheckout = await requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${httpRental.id}/check-out`,
    salesSession.cookie,
  );
  assert.equal(httpCheckout.status, 200, JSON.stringify(httpCheckout.body));
  assert.equal(httpCheckout.body.status, "CHECKED_OUT");
  assert.equal(httpCheckout.body.endReason, "CHECKED_OUT");
  assert.equal(httpCheckout.body.billing.billableMinutes, 60);
  assert.equal(httpCheckout.body.billing.amount, 80_000);
  assert.equal(httpCheckout.body.order.status, "OPEN");
  assert.ok(httpCheckout.body.checkedOutAt > httpRental.checkedInAt.toISOString());

  const httpPreviewAgain = await requestJson(
    base,
    "GET",
    `/api/v1/room-rentals/${httpRental.id}/checkout-preview`,
    salesSession.cookie,
  );
  assert.equal(httpPreviewAgain.status, 409);
  assert.equal(httpPreviewAgain.body.error.code, "RENTAL_NOT_IN_USE");

  // 11. Paying the first order after transfer leaves the destination rental unlinked so checkout opens a fresh order.
  const roomEarlyPayFrom = await roomFor("CP01");
  const roomEarlyPayTo = await roomFor("CP02");
  const firstRental = await seedRentalRecord(db, {
    roomId: roomEarlyPayFrom.id,
    contactName: "Early Pay Guest",
    phone: "0900008001",
    guestCount: 2,
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
    hourlyRate: 80_000,
    minimumDurationMinutes: 60,
    roundingMinutes: 15,
  });
  const earlyPayMoved = await moveRoomRental(
    salesSession.token,
    firstRental.id,
    { roomId: roomEarlyPayTo.id },
    vn("14:20:00"),
  );
  const firstOrderId = earlyPayMoved.to.order?.id;
  assert.ok(firstOrderId);
  await seedOrderItem(db, {
    orderId: firstOrderId,
    menuItemId: menuItem.id,
    quantity: 1,
    preparedQuantity: 1,
    cancelledQuantity: 0,
    unitPrice: 20_000,
  });
  await db.order.update({
    where: { id: firstOrderId },
    data: { status: "PAID", totalAmount: 60_000 },
  });
  await seedCollection(db, {
    shiftId: shift.id,
    amount: 60_000,
    allocations: [{ orderId: firstOrderId, amount: 60_000 }],
  });

  // Preview prices only the destination segment (carried minimum = 30 min -> 40,000), ignoring the paid order.
  const earlyPayPreview = await readCheckoutPreview(
    salesSession.token,
    earlyPayMoved.to.id,
    vn("14:40:00"),
  );
  assert.deepEqual(earlyPayPreview, {
    at: vn("14:40:00").toISOString(),
    actualMinutes: 20,
    billableMinutes: 30,
    roomCharge: 40_000,
    itemsAmount: 0,
    total: 40_000,
  });

  // Check-out opens a fresh OPEN order for the destination segment and leaves the paid order untouched.
  const earlyPayOut = await checkOutRoomRental(
    salesSession.token,
    earlyPayMoved.to.id,
    vn("14:40:00"),
  );
  assert.equal(earlyPayOut.status, "CHECKED_OUT");
  assert.equal(earlyPayOut.endReason, "CHECKED_OUT");
  assert.deepEqual(earlyPayOut.readyBlockers, ["ORDER_UNPAID"]);
  assert.ok(earlyPayOut.order);
  const secondOrderId = earlyPayOut.order.id;
  assert.notEqual(secondOrderId, firstOrderId);
  assert.equal(earlyPayOut.order.status, "OPEN");
  assert.equal(earlyPayOut.order.roomCharge, 40_000);
  assert.equal(earlyPayOut.order.itemsAmount, 0);
  assert.equal(earlyPayOut.order.total, 40_000);

  const paidOrderAfter = await db.order.findUniqueOrThrow({ where: { id: firstOrderId } });
  assert.equal(paidOrderAfter.status, "PAID");
  assert.equal(paidOrderAfter.totalAmount, 60_000);
  const secondOrderAfter = await db.order.findUniqueOrThrow({ where: { id: secondOrderId } });
  assert.equal(secondOrderAfter.status, "OPEN");
  assert.equal(secondOrderAfter.totalAmount, 40_000);

  // Settling the second order unblocks and completes room readiness.
  await db.order.update({ where: { id: secondOrderId }, data: { status: "PAID" } });
  await seedCollection(db, {
    shiftId: shift.id,
    amount: 40_000,
    allocations: [{ orderId: secondOrderId, amount: 40_000 }],
  });
  const ready = await confirmRoomReady(salesSession.token, earlyPayMoved.to.id, vn("14:45:00"));
  assert.equal(ready.status, "COMPLETED");
  assert.deepEqual(ready.readyBlockers, []);

  // A rental explicitly linked to a closed order also ignores that closed order in checkout-preview.
  const roomClosedLink = await roomFor("CP03");
  const closedLinkRental = await seedRentalRecord(db, {
    roomId: roomClosedLink.id,
    contactName: "Closed Link Preview",
    phone: "0900008002",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });
  const closedOrder = await seedOrder(db, {
    shiftId: shift.id,
    roomRentalId: closedLinkRental.id,
    status: "PAID",
    totalAmount: 20_000,
  });
  await seedOrderItem(db, {
    orderId: closedOrder.id,
    menuItemId: menuItem.id,
    quantity: 1,
    preparedQuantity: 1,
    cancelledQuantity: 0,
    unitPrice: 20_000,
  });
  await linkRentalToOrder(db, closedLinkRental.id, closedOrder.id);
  const closedLinkPreview = await readCheckoutPreview(
    salesSession.token,
    closedLinkRental.id,
    vn("14:40:00"),
  );
  assert.deepEqual(closedLinkPreview, {
    at: vn("14:40:00").toISOString(),
    actualMinutes: 40,
    billableMinutes: 60,
    roomCharge: 80_000,
    itemsAmount: 0,
    total: 80_000,
  });

  const overflowRoom = await roomFor("COBIG");
  const overflowTarget = await roomFor("COFREE");
  const expensiveRental = await seedRentalRecord(db, {
    roomId: overflowRoom.id,
    contactName: "High amount guest",
    phone: "0900008003",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("17:00:00"),
    hourlyRate: MAX_UNSIGNED_INT,
  });
  const tooExpensiveAt = vn("16:00:00");
  const before = {
    orders: await db.order.count(),
    rentals: await db.roomRental.count(),
    auditLogs: await db.auditLog.count(),
  };
  await expectApiError(moveRoomRental(
    salesSession.token, expensiveRental.id, { roomId: overflowTarget.id }, tooExpensiveAt,
  ), 400, "INVALID_INPUT");
  await expectApiError(checkOutRoomRental(
    salesSession.token, expensiveRental.id, tooExpensiveAt,
  ), 400, "INVALID_INPUT");
  const unchanged = await db.roomRental.findUniqueOrThrow({ where: { id: expensiveRental.id } });
  assert.equal(unchanged.checkedOutAt, null);
  assert.equal(unchanged.amount, null);
  assert.equal(unchanged.roomChargeOrderId, null);
  assert.deepEqual({
    orders: await db.order.count(),
    rentals: await db.roomRental.count(),
    auditLogs: await db.auditLog.count(),
  }, before);

  const atLimit = await checkOutRoomRental(salesSession.token, expensiveRental.id, vn("15:00:00"));
  assert.equal(atLimit.billing?.amount, MAX_UNSIGNED_INT);
});
