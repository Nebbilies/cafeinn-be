import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/common/api-error.ts";
import { formatOrderCode } from "../src/common/utils/order-code.ts";
import { bookingCodeFor } from "../src/modules/bookings/bookings.public.ts";
import { openOrReuseRoomChargeOrder } from "../src/modules/orders/orders.public.ts";
import { loadRoomRentalDto } from "../src/modules/rentals/rentals.service.ts";
import { findRoomAvailability, hasUnreadyRoomRental } from "../src/modules/rooms/rooms.public.ts";
import { roomsTestDatabaseUrl } from "./support/rooms-test-database.ts";
import { login, requestJson } from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import { withClosedShift } from "./support/orders-fixture.ts";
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
  seedRoomMovedAudit,
} from "./support/rentals-fixture.ts";

const url = roomsTestDatabaseUrl(process.env.ROOMS_TEST_DATABASE_URL);
process.env.DATABASE_URL = url;

const { createApp } = await import("../src/app.ts");
const { getPrisma } = await import("../src/database/prisma.ts");
const { transaction } = await import("../src/database/transaction.ts");

function vn(time: string, date = "2026-12-20"): Date {
  return new Date(`${date}T${time}+07:00`);
}

test("rentals detail, AWAITING_READY availability, chain blockers, and conditional-shift order seam", async (context) => {
  const db = getPrisma();
  context.after(async () => {
    await db.$disconnect();
  });

  const { sales, nonSales } = await seedRentalStaff(db);
  const { shift, menuItem } = await seedRentalCatalog(db, sales.id);

  const roomA = await seedRentalRoom(db, { code: "RT01", name: "Rental Room 1" });
  const roomB = await seedRentalRoom(db, { code: "RT02", name: "Rental Room 2" });
  const roomC = await seedRentalRoom(db, { code: "RT03", name: "Rental Room 3" });
  const roomFree = await seedRentalRoom(db, { code: "RT04", name: "Free Room" });
  const roomBooked = await seedRentalRoom(db, { code: "RT05", name: "Booked Room" });

  // 1. Authorization (403 FORBIDDEN) and 404 RENTAL_NOT_FOUND over HTTP.
  const base = await serve(createApp(), context);
  const salesSession = await login(base, sales.username, RENTALS_STAFF_PASSWORD);
  const nonSalesSession = await login(base, nonSales.username, RENTALS_STAFF_PASSWORD);

  const forbidden = await requestJson(base, "GET", "/api/v1/room-rentals/1", nonSalesSession.cookie);
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, "FORBIDDEN");

  const missing = await requestJson(base, "GET", "/api/v1/room-rentals/999999", salesSession.cookie);
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "RENTAL_NOT_FOUND");

  // 2. Booked IN_USE rental falls back to booking contact and returns snapshot + booking code.
  const booking = await db.roomBooking.create({
    data: {
      roomId: roomBooked.id,
      contactName: "Booked Guest",
      phone: "0900001111",
      channel: "STAFF_ASSISTED",
      guestCount: 3,
      expectedCheckinAt: vn("10:00:00"),
      expectedCheckoutAt: vn("12:00:00"),
      status: "CHECKED_IN",
    },
  });
  const bookedRental = await seedRentalRecord(db, {
    roomId: roomBooked.id,
    roomBookingId: booking.id,
    guestCount: 3,
    checkedInAt: vn("10:00:00"),
    expectedCheckoutAt: vn("12:00:00"),
  });

  const httpBooked = await requestJson(
    base,
    "GET",
    `/api/v1/room-rentals/${bookedRental.id}`,
    salesSession.cookie,
  );
  assert.equal(httpBooked.status, 200);
  assert.equal(httpBooked.body.checkInType, "BOOKED");
  assert.deepEqual(httpBooked.body.booking, {
    id: booking.id,
    code: bookingCodeFor(booking.id),
  });
  assert.equal(httpBooked.body.contactName, "Booked Guest");
  assert.equal(httpBooked.body.phone, "0900001111");
  assert.equal(httpBooked.body.status, "IN_USE");
  assert.equal(httpBooked.body.endReason, null);
  assert.equal(httpBooked.body.billing, null);
  assert.equal(httpBooked.body.order, null);
  assert.deepEqual(httpBooked.body.readyBlockers, []);
  assert.deepEqual(httpBooked.body.snapshot, {
    hourlyRate: 80_000,
    minimumDurationMinutes: 60,
    roundingBlockMinutes: 15,
  });

  // Deterministic clock check via loadRoomRentalDto for overstay + estimatedAmount + allowedActions.
  const activeDto = await transaction((tx) =>
    loadRoomRentalDto(tx, bookedRental.id, vn("12:15:00")),
  );
  assert.equal(activeDto.overstay, true);
  assert.equal(activeDto.estimatedAmount, 180_000);
  assert.ok(activeDto.allowedActions.includes("CHECK_OUT"));
  assert.ok(activeDto.allowedActions.includes("MOVE"));

  // 3. AWAITING_READY busy interval vs COMPLETED unblocking + public privacy.
  const unreadyRental = await seedRentalRecord(db, {
    roomId: roomA.id,
    contactName: "Waiting Guest",
    phone: "0900002222",
    checkedInAt: vn("09:00:00"),
    expectedCheckoutAt: vn("11:00:00"),
    checkedOutAt: vn("09:40:00"),
    amount: 80_000,
  });
  const completedRental = await seedRentalRecord(db, {
    roomId: roomFree.id,
    contactName: "Done Guest",
    phone: "0900003333",
    checkedInAt: vn("09:00:00"),
    expectedCheckoutAt: vn("11:00:00"),
    checkedOutAt: vn("09:40:00"),
    readyConfirmedAt: vn("09:45:00"),
    amount: 80_000,
  });

  assert.equal(await transaction((tx) => hasUnreadyRoomRental(tx, roomA.id)), true);
  assert.equal(await transaction((tx) => hasUnreadyRoomRental(tx, roomFree.id)), false);

  const dayInterval = { start: vn("07:00:00"), end: vn("23:00:00") };
  const staffAvail = await transaction((tx) =>
    findRoomAvailability(tx, {
      interval: dayInterval,
      guestCount: 1,
      roomIds: [roomA.id, roomFree.id],
      includeContacts: true,
      now: vn("10:10:00"),
    }),
  );
  const roomAAvail = staffAvail.find((room) => room.id === roomA.id);
  const roomFreeAvail = staffAvail.find((room) => room.id === roomFree.id);
  assert.deepEqual(roomAAvail?.busyIntervals, [
    {
      kind: "RENTAL",
      status: "AWAITING_READY",
      rentalId: unreadyRental.id,
      startsAt: vn("09:00:00"),
      endsAt: vn("10:30:00"),
      contactName: "Waiting Guest",
      phone: "0900002222",
    },
  ]);
  assert.deepEqual(roomFreeAvail?.busyIntervals, []);

  // When checkedOutAt is past the current cell end, keep checkedOutAt.
  const futureCellAvail = await transaction((tx) =>
    findRoomAvailability(tx, {
      interval: dayInterval,
      guestCount: 1,
      roomIds: [roomA.id],
      includeContacts: true,
      now: vn("09:20:00"),
    }),
  );
  assert.equal(
    futureCellAvail[0]?.busyIntervals[0]?.endsAt.toISOString(),
    vn("09:40:00").toISOString(),
  );

  // Public availability hides contact details and rental IDs.
  const publicAvail = await transaction((tx) =>
    findRoomAvailability(tx, {
      interval: dayInterval,
      guestCount: 1,
      roomIds: [roomA.id],
      includeContacts: false,
      now: vn("10:10:00"),
    }),
  );
  assert.deepEqual(publicAvail[0]?.busyIntervals, [
    { kind: "RENTAL", startsAt: vn("09:00:00"), endsAt: vn("10:30:00") },
  ]);

  // 4. Unready rental with no order reports ORDER_UNPAID.
  const noOrderDto = await transaction((tx) =>
    loadRoomRentalDto(tx, unreadyRental.id, vn("10:10:00")),
  );
  assert.equal(noOrderDto.status, "CHECKED_OUT");
  assert.equal(noOrderDto.endReason, "CHECKED_OUT");
  assert.deepEqual(noOrderDto.readyBlockers, ["ORDER_UNPAID"]);
  assert.deepEqual(noOrderDto.allowedActions, ["CHECK_OUT"]);

  // COMPLETED rental exposes empty blockers and empty allowedActions.
  const completedDto = await transaction((tx) =>
    loadRoomRentalDto(tx, completedRental.id, vn("10:10:00")),
  );
  assert.equal(completedDto.status, "COMPLETED");
  assert.deepEqual(completedDto.readyBlockers, []);
  assert.deepEqual(completedDto.allowedActions, []);

  // 5. 2-hop transfer chain (hopA -> hopB -> hopC) with shared unpaid order and pending item.
  const hopA = await seedRentalRecord(db, {
    roomId: roomA.id,
    contactName: "Chain Guest",
    phone: "0900004444",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
    checkedOutAt: vn("14:20:00"),
    hourlyRate: 80_000,
    minimumDurationMinutes: 60,
    roundingMinutes: 15,
    amount: 40_000,
  });
  const hopB = await seedRentalRecord(db, {
    roomId: roomB.id,
    contactName: "Chain Guest",
    phone: "0900004444",
    checkedInAt: vn("14:20:00"),
    expectedCheckoutAt: vn("16:00:00"),
    checkedOutAt: vn("14:40:00"),
    hourlyRate: 80_000,
    minimumDurationMinutes: 30,
    roundingMinutes: 15,
    amount: 40_000,
  });
  const hopC = await seedRentalRecord(db, {
    roomId: roomC.id,
    contactName: "Chain Guest",
    phone: "0900004444",
    checkedInAt: vn("14:40:00"),
    expectedCheckoutAt: vn("16:00:00"),
    checkedOutAt: vn("15:30:00"),
    hourlyRate: 80_000,
    minimumDurationMinutes: 0,
    roundingMinutes: 15,
    amount: 80_000,
  });
  const sharedOrder = await seedOrder(db, {
    shiftId: shift.id,
    roomRentalId: hopA.id,
    totalAmount: 180_000,
  });
  await linkRentalToOrder(db, hopA.id, sharedOrder.id);
  await linkRentalToOrder(db, hopB.id, sharedOrder.id);
  await linkRentalToOrder(db, hopC.id, sharedOrder.id);
  const item = await seedOrderItem(db, {
    orderId: sharedOrder.id,
    menuItemId: menuItem.id,
    quantity: 2,
    preparedQuantity: 1,
    cancelledQuantity: 0,
    unitPrice: 20_000,
  });
  await seedRoomMovedAudit(db, {
    fromRentalId: hopA.id,
    toRentalId: hopB.id,
    fromRoomId: roomA.id,
    toRoomId: roomB.id,
    orderId: sharedOrder.id,
  });
  await seedRoomMovedAudit(db, {
    fromRentalId: hopB.id,
    toRentalId: hopC.id,
    fromRoomId: roomB.id,
    toRoomId: roomC.id,
    orderId: sharedOrder.id,
  });

  const [dtoA, dtoB, dtoC] = await transaction(async (tx) => [
    await loadRoomRentalDto(tx, hopA.id, vn("15:35:00")),
    await loadRoomRentalDto(tx, hopB.id, vn("15:35:00")),
    await loadRoomRentalDto(tx, hopC.id, vn("15:35:00")),
  ]);

  assert.equal(dtoA.endReason, "MOVED");
  assert.equal(dtoA.movedFromRentalId, null);
  assert.equal(dtoA.movedToRentalId, hopB.id);
  assert.deepEqual(dtoA.readyBlockers, []);
  assert.deepEqual(dtoA.allowedActions, ["CONFIRM_READY"]);

  assert.equal(dtoB.endReason, "MOVED");
  assert.equal(dtoB.movedFromRentalId, hopA.id);
  assert.equal(dtoB.movedToRentalId, hopC.id);
  assert.deepEqual(dtoB.readyBlockers, []);
  assert.deepEqual(dtoB.allowedActions, ["CONFIRM_READY"]);

  assert.equal(dtoC.endReason, "CHECKED_OUT");
  assert.equal(dtoC.movedFromRentalId, hopB.id);
  assert.equal(dtoC.movedToRentalId, null);
  assert.deepEqual(dtoC.readyBlockers, ["ORDER_UNPAID", "ITEMS_PENDING"]);
  assert.deepEqual(dtoC.allowedActions, ["CHECK_OUT"]);
  assert.deepEqual(dtoC.order, {
    id: sharedOrder.id,
    code: formatOrderCode(sharedOrder.id),
    status: "OPEN",
    roomCharge: 160_000,
    itemsAmount: 40_000,
    paidAmount: 0,
    total: 200_000,
  });

  // Settle order and finish preparing item -> hopC becomes ready-confirmable.
  await seedCollection(db, {
    shiftId: shift.id,
    amount: 200_000,
    allocations: [{ orderId: sharedOrder.id, amount: 200_000 }],
  });
  await db.orderItem.update({
    where: { id: item.id },
    data: { preparedQuantity: 2 },
  });
  const settledC = await transaction((tx) => loadRoomRentalDto(tx, hopC.id, vn("15:40:00")));
  assert.deepEqual(settledC.readyBlockers, []);
  assert.deepEqual(settledC.allowedActions, ["CHECK_OUT", "CONFIRM_READY"]);

  // 6. Conditional-shift seam in openOrReuseRoomChargeOrder.
  const noOrderRental = await seedRentalRecord(db, {
    roomId: roomFree.id,
    contactName: "No Order Guest",
    phone: "0900005555",
    checkedInAt: vn("16:00:00"),
    expectedCheckoutAt: vn("17:00:00"),
    amount: 80_000,
  });
  const openOrderRental = await seedRentalRecord(db, {
    roomId: roomFree.id,
    contactName: "Open Order Guest",
    phone: "0900006666",
    checkedInAt: vn("17:00:00"),
    expectedCheckoutAt: vn("18:00:00"),
    amount: 80_000,
  });
  const existingOpenOrder = await seedOrder(db, {
    shiftId: shift.id,
    roomRentalId: openOrderRental.id,
    status: "OPEN",
    totalAmount: 0,
  });

  await withClosedShift(db, shift.id, async () => {
    await assert.rejects(
      () =>
        transaction((tx) =>
          openOrReuseRoomChargeOrder(tx, {
            rentalId: noOrderRental.id,
            createdByEmployeeId: sales.id,
          }),
        ),
      (error) => error instanceof ApiError && error.status === 409 && error.code === "SHIFT_NOT_OPEN",
    );

    const reused = await transaction((tx) =>
      openOrReuseRoomChargeOrder(tx, {
        rentalId: openOrderRental.id,
        createdByEmployeeId: sales.id,
      }),
    );
    assert.equal(reused.orderId, existingOpenOrder.id);
    assert.equal(reused.roomCharge, 80_000);
    assert.equal(reused.totalAmount, 80_000);
  });
});
