import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import mariadb, { type Connection } from "mariadb";
import { ApiError } from "../src/common/api-error.ts";
import { formatOrderCode } from "../src/common/utils/order-code.ts";
import { createDatabaseOptions } from "../src/database/connection-options.ts";
import { hashPassword } from "../src/modules/auth/auth-password.ts";
import { MILLISECONDS_PER_DAY } from "../src/common/constants/time.constants.ts";
import { vietnamDate } from "../src/common/utils/time-interval.ts";
import { rentalClosingInstant } from "../src/modules/rentals/rentals.billing.ts";
import {
  moveRoomRental,
  MoveTargetUnavailableError,
  readMoveOptions,
} from "../src/modules/rentals/rentals.move.service.ts";
import { loadRoomRentalDto } from "../src/modules/rentals/rentals.service.ts";
import { nextHalfHourBoundary } from "../src/modules/rooms/rooms.public.ts";
import { login, requestJson } from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import { withClosedShift } from "./support/orders-fixture.ts";
import {
  RENTALS_STAFF_PASSWORD,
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

function vn(time: string, date = "2026-12-20"): Date {
  return new Date(`${date}T${time}+07:00`);
}

async function waitForInnoDbLockWaits(
  observer: Connection,
  expectedCount: number,
  workers: readonly Promise<unknown>[],
) {
  const controller = new AbortController();
  let lastRows: { trx_state: string; trx_query: string | null }[] = [];
  const observed = (async () => {
    while (!controller.signal.aborted) {
      await delay(25, undefined, { signal: controller.signal }); // NOSONAR -- bound polling frequency while waiting for real InnoDB lock wait.
      const rows = await observer.query< // NOSONAR -- observe InnoDB lock waits before polling again.
        { trx_state: string; trx_query: string | null }[]
      >(
        `SELECT trx_state, trx_query FROM information_schema.INNODB_TRX`,
      );
      lastRows = rows;
      const waiting = rows.filter(
        (row) => row.trx_state === "LOCK WAIT" && (row.trx_query?.includes("study_rooms") ?? false),
      ).length;
      if (waiting >= expectedCount) return;
      const procs = await observer.query< // NOSONAR -- fallback visibility for MariaDB 13.x Execute/Sending data lock waits.
        { Command: string; Info: string | null; Time: number | bigint }[]
      >(
        `SELECT Command, Info, Time FROM information_schema.PROCESSLIST`,
      );
      const waitingProcs = procs.filter(
        (proc) =>
          proc.Command === "Execute" &&
          (proc.Info?.includes("study_rooms") ?? false) &&
          (proc.Info?.includes("FOR UPDATE") ?? false) &&
          Number(proc.Time) >= 0,
      ).length;
      if (waitingProcs >= expectedCount) return;
    }
  })();
  try {
    await Promise.race([
      observed,
      Promise.race(workers).then(() => {
        throw new Error("A worker settled before reaching the study_rooms lock wait.");
      }),
      delay(5_000, undefined, { signal: controller.signal, ref: false }).then(() => {
        throw new Error(
          `Expected ${expectedCount} InnoDB lock wait(s) on study_rooms within 5000 ms; trx=${JSON.stringify(lastRows)}.`,
        );
      }),
    ]);
  } finally {
    controller.abort();
    await observed.catch(() => undefined);
  }
}

test("move-options, move lifecycle, 2-hop minimum carryover, shift rules, overstay, HTTP errors, and gated concurrency", async (context) => {
  const db = getPrisma();
  context.after(async () => {
    await db.$disconnect();
  });

  const { sales, nonSales } = await seedRentalStaff(db);
  const { shift, menuItem } = await seedRentalCatalog(db, sales.id);

  const roomP1 = await seedRentalRoom(db, { code: "MV01", capacity: 4, hourlyRate: 80_000, minimumDurationMinutes: 60 });
  const roomP2 = await seedRentalRoom(db, { code: "MV02", capacity: 4, hourlyRate: 60_000, minimumDurationMinutes: 60 });
  const roomP3 = await seedRentalRoom(db, { code: "MV03", capacity: 4, hourlyRate: 50_000, minimumDurationMinutes: 60 });
  const roomMaint = await seedRentalRoom(db, { code: "MV04", status: "MAINTENANCE" });
  const roomOcc = await seedRentalRoom(db, { code: "MV05", capacity: 6 });
  const roomUnready = await seedRentalRoom(db, { code: "MV06", capacity: 6 });
  const roomSmall = await seedRentalRoom(db, { code: "MV07", capacity: 2 });
  const roomConflict = await seedRentalRoom(db, { code: "MV08", capacity: 6 });
  const roomDeleted = await seedRentalRoom(db, { code: "MV09", capacity: 6 });
  await db.studyRoom.update({
    where: { id: roomDeleted.id },
    data: { deletedAt: vn("08:00:00") },
  });

  const base = await serve(createApp(), context);
  const salesSession = await login(base, sales.username, RENTALS_STAFF_PASSWORD);
  const nonSalesSession = await login(base, nonSales.username, RENTALS_STAFF_PASSWORD);

  // Occupy roomOcc, leave roomUnready awaiting ready, and book roomConflict.
  await seedRentalRecord(db, {
    roomId: roomOcc.id,
    contactName: "Occupied Guest",
    phone: "0900001001",
    checkedInAt: vn("13:00:00"),
    expectedCheckoutAt: vn("14:00:00"),
  });
  await seedRentalRecord(db, {
    roomId: roomUnready.id,
    contactName: "Unready Guest",
    phone: "0900001002",
    checkedInAt: vn("12:00:00"),
    expectedCheckoutAt: vn("13:30:00"),
    checkedOutAt: vn("13:30:00"),
    amount: 120_000,
  });
  await db.roomBooking.create({
    data: {
      roomId: roomConflict.id,
      contactName: "Later Booking",
      phone: "0900001003",
      channel: "STAFF_ASSISTED",
      guestCount: 2,
      expectedCheckinAt: vn("15:00:00"),
      expectedCheckoutAt: vn("17:00:00"),
      status: "HELD",
    },
  });

  // Active walk-in rental in MV01 (3 guests, 14:00 -> 16:00, 80k/h, min 60, block 15).
  const hop1 = await seedRentalRecord(db, {
    roomId: roomP1.id,
    contactName: "Transfer Guest",
    phone: "0900002000",
    guestCount: 3,
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
    hourlyRate: 80_000,
    minimumDurationMinutes: 60,
    roundingMinutes: 15,
  });

  // 1. Authorization (403 FORBIDDEN) and 404 RENTAL_NOT_FOUND over HTTP.
  const forbiddenOpts = await requestJson(
    base,
    "GET",
    `/api/v1/room-rentals/${hop1.id}/move-options`,
    nonSalesSession.cookie,
  );
  assert.equal(forbiddenOpts.status, 403);
  assert.equal(forbiddenOpts.body.error.code, "FORBIDDEN");

  const forbiddenMove = await requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${hop1.id}/move`,
    nonSalesSession.cookie,
    { roomId: roomP2.id },
  );
  assert.equal(forbiddenMove.status, 403);
  assert.equal(forbiddenMove.body.error.code, "FORBIDDEN");

  const missingOpts = await requestJson(
    base,
    "GET",
    "/api/v1/room-rentals/999999/move-options",
    salesSession.cookie,
  );
  assert.equal(missingOpts.status, 404);
  assert.equal(missingOpts.body.error.code, "RENTAL_NOT_FOUND");

  const missingMove = await requestJson(
    base,
    "POST",
    "/api/v1/room-rentals/999999/move",
    salesSession.cookie,
    { roomId: roomP2.id },
  );
  assert.equal(missingMove.status, 404);
  assert.equal(missingMove.body.error.code, "RENTAL_NOT_FOUND");

  // 2. move-options reasons and currentCharge (0 when now <= checkedInAt, no-minimum after).
  const beforeStartOpts = await readMoveOptions(
    salesSession.token,
    hop1.id,
    vn("13:55:00"),
  );
  assert.equal(beforeStartOpts.currentCharge, 0);
  const beforeStartCodes = new Set(beforeStartOpts.rooms.map((room) => room.code));
  assert.ok(!beforeStartCodes.has("MV01"), "excludes current room");
  assert.ok(!beforeStartCodes.has("MV09"), "excludes deleted room");

  const opts = await readMoveOptions(salesSession.token, hop1.id, vn("14:20:00"));
  assert.equal(opts.currentCharge, 40_000, "20 min -> 30 min block at 80k/h, no minimum");
  const byCode = new Map(opts.rooms.map((room) => [room.code, room]));
  assert.equal(byCode.get("MV02")?.available, true);
  assert.equal(byCode.get("MV02")?.reason, null);
  assert.equal(byCode.get("MV04")?.available, false);
  assert.equal(byCode.get("MV04")?.reason, "ROOM_UNAVAILABLE");
  assert.equal(byCode.get("MV05")?.available, false);
  assert.equal(byCode.get("MV05")?.reason, "ROOM_OCCUPIED");
  assert.equal(byCode.get("MV06")?.available, false);
  assert.equal(byCode.get("MV06")?.reason, "ROOM_NOT_READY");
  assert.equal(byCode.get("MV07")?.available, false);
  assert.equal(byCode.get("MV07")?.reason, "CAPACITY_EXCEEDED");
  assert.equal(byCode.get("MV08")?.available, false);
  assert.equal(byCode.get("MV08")?.reason, "SLOT_CONFLICT");

  const freeRoomIds = [roomP2.id, roomP3.id];
  await db.studyRoom.updateMany({
    where: { id: { in: freeRoomIds } },
    data: { status: "MAINTENANCE" },
  });
  try {
    const at = vn("14:20:00");
    const detail = await transaction((tx) => loadRoomRentalDto(tx, hop1.id, at));
    assert.ok(!detail.allowedActions.includes("MOVE"));
    const blockedOptions = await readMoveOptions(salesSession.token, hop1.id, at);
    assert.ok(blockedOptions.rooms.every((option) => !option.available));
  } finally {
    await db.studyRoom.updateMany({
      where: { id: { in: freeRoomIds } },
      data: { status: "ACTIVE" },
    });
  }

  // 3. Same-room 400 and MOVE_TARGET_UNAVAILABLE 409 (zero persisted changes).
  const sameRoomRes = await requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${hop1.id}/move`,
    salesSession.cookie,
    { roomId: roomP1.id },
  );
  assert.equal(sameRoomRes.status, 400);
  assert.equal(sameRoomRes.body.error.code, "INVALID_INPUT");

  // Use a rental dated tomorrow in Vietnam time so the real server clock is always before its closing instant.
  const tomorrowVn = vietnamDate(new Date(Date.now() + MILLISECONDS_PER_DAY));
  const blockedHttpSource = await seedRentalRecord(db, {
    roomId: roomP3.id,
    contactName: "Blocked HTTP Guest",
    phone: "0900002009",
    guestCount: 2,
    checkedInAt: vn("08:00:00", tomorrowVn),
    expectedCheckoutAt: vn("10:00:00", tomorrowVn),
  });
  const blockedHttp = await requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${blockedHttpSource.id}/move`,
    salesSession.cookie,
    { roomId: roomOcc.id },
  );
  assert.equal(blockedHttp.status, 409);
  assert.equal(blockedHttp.body.error.code, "MOVE_TARGET_UNAVAILABLE");
  assert.equal(blockedHttp.body.error.reason, "ROOM_OCCUPIED");
  await db.roomRental.delete({ where: { id: blockedHttpSource.id } });

  await assert.rejects(
    () => moveRoomRental(salesSession.token, hop1.id, { roomId: roomMaint.id }, vn("14:20:00")),
    (error) =>
      error instanceof MoveTargetUnavailableError &&
      error.reason === "ROOM_UNAVAILABLE",
  );
  await assert.rejects(
    () => moveRoomRental(salesSession.token, hop1.id, { roomId: roomUnready.id }, vn("14:20:00")),
    (error) =>
      error instanceof MoveTargetUnavailableError &&
      error.reason === "ROOM_NOT_READY",
  );
  await assert.rejects(
    () => moveRoomRental(salesSession.token, hop1.id, { roomId: roomSmall.id }, vn("14:20:00")),
    (error) =>
      error instanceof MoveTargetUnavailableError &&
      error.status === 409 &&
      error.code === "MOVE_TARGET_UNAVAILABLE" &&
      error.reason === "CAPACITY_EXCEEDED",
  );
  await assert.rejects(
    () => moveRoomRental(salesSession.token, hop1.id, { roomId: roomConflict.id }, vn("14:20:00")),
    (error) =>
      error instanceof MoveTargetUnavailableError &&
      error.reason === "SLOT_CONFLICT",
  );
  await assert.rejects(
    () => moveRoomRental(salesSession.token, hop1.id, { roomId: roomDeleted.id }, vn("14:20:00")),
    (error) =>
      error instanceof MoveTargetUnavailableError &&
      error.reason === "ROOM_UNAVAILABLE",
  );
  await assert.rejects(
    () => moveRoomRental(salesSession.token, hop1.id, { roomId: roomP2.id }, vn("14:00:00")),
    (error) => error instanceof ApiError && error.status === 409 && error.code === "CHECKOUT_FAILED",
  );
  await assert.rejects(
    () => moveRoomRental(salesSession.token, hop1.id, { roomId: roomP2.id }, vn("23:00:00")),
    (error) => error instanceof ApiError && error.status === 400 && error.code === "INVALID_TIME_RANGE",
  );

  // Verify zero writes happened on rejected moves.
  const unchangedHop1 = await db.roomRental.findUniqueOrThrow({ where: { id: hop1.id } });
  assert.equal(unchangedHop1.checkedOutAt, null);
  assert.equal(unchangedHop1.roomChargeOrderId, null);
  assert.equal(await db.order.count(), 0);
  assert.equal(await db.auditLog.count({ where: { action: "ROOM_MOVED" } }), 0);

  // 4. Conditional shift: no open order + closed shift -> 409 SHIFT_NOT_OPEN and zero writes.
  await withClosedShift(db, shift.id, async () => {
    await assert.rejects(
      () => moveRoomRental(salesSession.token, hop1.id, { roomId: roomP2.id }, vn("14:20:00")),
      (error) => error instanceof ApiError && error.status === 409 && error.code === "SHIFT_NOT_OPEN",
    );
  });
  const afterClosedShiftAttempt = await db.roomRental.findUniqueOrThrow({ where: { id: hop1.id } });
  assert.equal(afterClosedShiftAttempt.checkedOutAt, null);
  assert.equal(afterClosedShiftAttempt.amount, null);
  assert.equal(await db.order.count(), 0);

  // 5. Hop 1 (MV01 -> MV02 at 14:20): creates shared order, no minimum on old, min 60 -> 30 on new.
  const hop1Move = await moveRoomRental(
    salesSession.token,
    hop1.id,
    { roomId: roomP2.id, reason: "AC issue" },
    vn("14:20:00"),
  );
  assert.equal(hop1Move.from.id, hop1.id);
  assert.equal(hop1Move.from.status, "CHECKED_OUT");
  assert.equal(hop1Move.from.endReason, "MOVED");
  assert.equal(hop1Move.from.movedToRentalId, hop1Move.to.id);
  assert.deepEqual(hop1Move.from.billing, {
    actualMinutes: 20,
    billableMinutes: 30,
    amount: 40_000,
  });
  assert.deepEqual(hop1Move.from.readyBlockers, []);
  assert.deepEqual(hop1Move.from.allowedActions, ["CONFIRM_READY"]);

  assert.equal(hop1Move.to.status, "IN_USE");
  assert.equal(hop1Move.to.room.id, roomP2.id);
  assert.equal(hop1Move.to.movedFromRentalId, hop1.id);
  assert.equal(hop1Move.to.checkedInAt, vn("14:20:00").toISOString());
  assert.equal(hop1Move.to.expectedCheckoutAt, vn("16:00:00").toISOString());
  assert.equal(hop1Move.to.contactName, "Transfer Guest");
  assert.equal(hop1Move.to.phone, "0900002000");
  assert.equal(hop1Move.to.guestCount, 3);
  assert.deepEqual(hop1Move.to.snapshot, {
    hourlyRate: 80_000,
    minimumDurationMinutes: 30,
    roundingBlockMinutes: 15,
  });
  assert.ok(hop1Move.to.order);
  const sharedOrderId = hop1Move.to.order.id;
  assert.equal(hop1Move.to.order.code, formatOrderCode(sharedOrderId));
  assert.equal(hop1Move.to.order.roomCharge, 40_000);
  assert.equal(hop1Move.to.order.total, 40_000);
  assert.equal(hop1Move.from.order?.id, sharedOrderId);

  // Confirm moved-from rental cannot be moved again or queried for move-options.
  await assert.rejects(
    () => readMoveOptions(salesSession.token, hop1.id, vn("14:25:00")),
    (error) => error instanceof ApiError && error.status === 409 && error.code === "RENTAL_NOT_IN_USE",
  );
  await assert.rejects(
    () => moveRoomRental(salesSession.token, hop1.id, { roomId: roomP3.id }, vn("14:25:00")),
    (error) => error instanceof ApiError && error.status === 409 && error.code === "RENTAL_NOT_IN_USE",
  );

  // Verify ROOM_MOVED audit payload matches CTE keys.
  const moveAudit = await db.auditLog.findFirstOrThrow({
    where: { action: "ROOM_MOVED", entityType: "RoomRental" },
  });
  assert.deepEqual(moveAudit.details, {
    from_rental_id: hop1.id,
    to_rental_id: hop1Move.to.id,
    from_room_id: roomP1.id,
    to_room_id: roomP2.id,
    order_id: sharedOrderId,
    reason: "AC issue",
  });

  // 6. Hop 2 (MV02 -> MV03 at 14:40) WITH CLOSED SHIFT: reuses open order, min 30 -> 0, single-counted total.
  await withClosedShift(db, shift.id, async () => {
    const hop2Move = await moveRoomRental(
      salesSession.token,
      hop1Move.to.id,
      { roomId: roomP3.id },
      vn("14:40:00"),
    );
    assert.equal(hop2Move.from.status, "CHECKED_OUT");
    assert.equal(hop2Move.from.endReason, "MOVED");
    assert.equal(hop2Move.from.movedFromRentalId, hop1.id);
    assert.equal(hop2Move.from.movedToRentalId, hop2Move.to.id);
    assert.deepEqual(hop2Move.from.readyBlockers, []);
    assert.deepEqual(hop2Move.from.allowedActions, ["CONFIRM_READY"]);
    assert.deepEqual(hop2Move.from.billing, {
      actualMinutes: 20,
      billableMinutes: 30,
      amount: 40_000,
    });
    assert.equal(hop2Move.to.movedFromRentalId, hop1Move.to.id);
    assert.deepEqual(hop2Move.to.snapshot, {
      hourlyRate: 80_000,
      minimumDurationMinutes: 0,
      roundingBlockMinutes: 15,
    });
    assert.equal(hop2Move.to.order?.id, sharedOrderId);
    assert.equal(hop2Move.to.order?.roomCharge, 80_000);
    assert.equal(hop2Move.to.order?.total, 80_000);
    assert.equal(await db.order.count(), 1, "still one shared order");

    const storedOrder = await db.order.findUniqueOrThrow({ where: { id: sharedOrderId } });
    assert.equal(storedOrder.totalAmount, 80_000);

    // Chain resolution from hop1 sees hop2 as successor and hop3 via loadRoomRentalDto.
    const reloadedHop1 = await transaction((tx) => loadRoomRentalDto(tx, hop1.id, vn("14:45:00")));
    assert.equal(reloadedHop1.movedToRentalId, hop1Move.to.id);
  });

  // 7. Overstay move advances expectedCheckoutAt to the next 30-min grid boundary and reuses open F&B order.
  const roomOverA = await seedRentalRoom(db, { code: "MV10", capacity: 4 });
  const roomOverB = await seedRentalRoom(db, { code: "MV11", capacity: 4 });
  const overstayRental = await seedRentalRecord(db, {
    roomId: roomOverA.id,
    contactName: "Overstay Guest",
    phone: "0900003000",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("15:00:00"),
  });
  const fbOrder = await seedOrder(db, {
    shiftId: shift.id,
    roomRentalId: overstayRental.id,
    totalAmount: 20_000,
  });
  await seedOrderItem(db, {
    orderId: fbOrder.id,
    menuItemId: menuItem.id,
    quantity: 1,
    preparedQuantity: 0,
    cancelledQuantity: 0,
    unitPrice: 20_000,
  });

  await withClosedShift(db, shift.id, async () => {
    const overstayMove = await moveRoomRental(
      salesSession.token,
      overstayRental.id,
      { roomId: roomOverB.id },
      vn("15:10:00"),
    );
    assert.equal(overstayMove.to.expectedCheckoutAt, vn("15:30:00").toISOString());
    assert.equal(overstayMove.to.order?.id, fbOrder.id);
    assert.equal(overstayMove.to.order?.itemsAmount, 20_000);
    assert.equal(overstayMove.to.order?.roomCharge, 100_000);
    assert.equal(overstayMove.to.order?.total, 120_000);
    assert.deepEqual(overstayMove.from.readyBlockers, []);
    assert.deepEqual(overstayMove.from.allowedActions, ["CONFIRM_READY"]);
  });

  // 8. Real HTTP 200 move response check (or 400 INVALID_TIME_RANGE past 22:30 VN time).
  const roomHttpA = await seedRentalRoom(db, { code: "MV12", capacity: 4 });
  const roomHttpB = await seedRentalRoom(db, { code: "MV13", capacity: 4 });
  const now = new Date();
  const checkedIn = new Date(now.getTime() - 10 * 60_000);
  const expectedOut = nextHalfHourBoundary(now);
  const httpRental = await seedRentalRecord(db, {
    roomId: roomHttpA.id,
    contactName: "HTTP Move Guest",
    phone: "0900004000",
    checkedInAt: checkedIn,
    expectedCheckoutAt: expectedOut,
  });
  const httpRes = await requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${httpRental.id}/move`,
    salesSession.cookie,
    { roomId: roomHttpB.id, reason: "  Quiet room  " },
  );
  if (expectedOut <= rentalClosingInstant(checkedIn)) {
    assert.equal(httpRes.status, 200);
    assert.equal(httpRes.body.from.endReason, "MOVED");
    assert.equal(httpRes.body.to.status, "IN_USE");
    assert.equal(httpRes.body.to.movedFromRentalId, httpRental.id);
    assert.equal(httpRes.body.from.movedToRentalId, httpRes.body.to.id);
  } else {
    assert.equal(httpRes.status, 400);
    assert.equal(httpRes.body.error.code, "INVALID_TIME_RANGE");
  }

  // 9. Gated concurrency: transfer serializes with concurrent transfers and check-in on the same target room.
  // Use a second staff employee/session so authorize()'s employee lock does not serialize the two workers
  // before they contend on the target study_rooms row lock.
  const salesRole = await db.role.findUniqueOrThrow({ where: { name: "SALES_STAFF" } });
  const sales2 = await db.employee.create({
    data: {
      username: "rental-sales-2",
      fullName: "Rental Sales Two",
      email: "rental-sales-2@example.test",
      passwordHash: await hashPassword(RENTALS_STAFF_PASSWORD),
      status: "ACTIVE",
      employeeRoles: { create: { roleId: salesRole.id } },
    },
  });
  const salesSession2 = await login(base, sales2.username, RENTALS_STAFF_PASSWORD);
  const token = salesSession.token;
  const token2 = salesSession2.token;
  const roomSource = await seedRentalRoom(db, { code: "CC01", capacity: 4 });
  const roomTarget = await seedRentalRoom(db, { code: "CC02", capacity: 4 });
  const roomOther = await seedRentalRoom(db, { code: "CC03", capacity: 4 });

  const rental1 = await seedRentalRecord(db, {
    roomId: roomSource.id,
    contactName: "Mover One",
    phone: "0900005001",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });
  const rental2 = await seedRentalRecord(db, {
    roomId: roomOther.id,
    contactName: "Mover Two",
    phone: "0900005002",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });

  const blocker = await mariadb.createConnection(createDatabaseOptions(url));
  context.after(async () => {
    await blocker.end();
  });

  // Scenario A: two concurrent moves targeting the same room (CC01 -> CC02 vs CC03 -> CC02).
  // Hold the target study_rooms FOR UPDATE lock on an independent connection until both workers
  // report a real InnoDB LOCK WAIT on study_rooms, then commit so both race directly inside InnoDB.
  let moveA: Promise<unknown> | undefined;
  let moveB: Promise<unknown> | undefined;
  await blocker.beginTransaction();
  try {
    await blocker.query("SELECT id FROM study_rooms WHERE id = ? FOR UPDATE", [roomTarget.id]);
    moveA = moveRoomRental(token, rental1.id, { roomId: roomTarget.id }, vn("14:30:00"));
    moveB = moveRoomRental(token2, rental2.id, { roomId: roomTarget.id }, vn("14:30:00"));
    await waitForInnoDbLockWaits(blocker, 2, [moveA, moveB]);
    await blocker.commit();

    const results = await Promise.allSettled([moveA, moveB]);
    const fulfilled = results.filter((item) => item.status === "fulfilled");
    const rejected = results.filter((item) => item.status === "rejected");
    assert.equal(fulfilled.length, 1, "exactly one move wins the target room");
    assert.equal(rejected.length, 1, "losing move is rejected");
    assert.ok(rejected[0].reason instanceof MoveTargetUnavailableError);
    assert.equal(rejected[0].reason.reason, "ROOM_OCCUPIED");
  } finally {
    await blocker.rollback().catch(() => undefined);
    const pendingMoves = [moveA, moveB].filter(
      (pending): pending is Promise<unknown> => pending !== undefined,
    );
    await Promise.allSettled(pendingMoves);
  }

  const activeInTarget = await db.roomRental.count({
    where: { roomId: roomTarget.id, checkedOutAt: null },
  });
  assert.equal(activeInTarget, 1);

  // Scenario B: move vs concurrent check-in on the same target room serialized by study_rooms FOR UPDATE.
  const roomTarget2 = await seedRentalRoom(db, { code: "CC04", capacity: 4 });
  const roomSrc2 = await seedRentalRoom(db, { code: "CC05", capacity: 4 });
  const rental3 = await seedRentalRecord(db, {
    roomId: roomSrc2.id,
    contactName: "Mover Three",
    phone: "0900005003",
    checkedInAt: vn("14:00:00"),
    expectedCheckoutAt: vn("16:00:00"),
  });

  let moveC: Promise<unknown> | undefined;
  await blocker.beginTransaction();
  try {
    await blocker.query("SELECT id FROM study_rooms WHERE id = ? FOR UPDATE", [roomTarget2.id]);
    await blocker.query(
      `INSERT INTO room_rentals
         (room_id, contact_name, phone, guest_count, checked_in_at, expected_checkout_at,
          hourly_rate, minimum_duration_minutes, rounding_minutes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        roomTarget2.id,
        "Concurrent Check-in",
        "0900005004",
        2,
        "2026-12-20 07:30:00.000",
        "2026-12-20 09:00:00.000",
        80_000,
        60,
        15,
      ],
    );
    moveC = moveRoomRental(token2, rental3.id, { roomId: roomTarget2.id }, vn("14:30:00"));
    await waitForInnoDbLockWaits(blocker, 1, [moveC]);
    await blocker.commit();

    await assert.rejects(
      () => moveC!,
      (error) =>
        error instanceof MoveTargetUnavailableError &&
        error.status === 409 &&
        error.code === "MOVE_TARGET_UNAVAILABLE" &&
        error.reason === "ROOM_OCCUPIED",
    );
  } finally {
    await blocker.rollback().catch(() => undefined);
    if (moveC !== undefined) await Promise.allSettled([moveC]);
  }

  const finalTarget2Active = await db.roomRental.count({
    where: { roomId: roomTarget2.id, checkedOutAt: null },
  });
  assert.equal(finalTarget2Active, 1);
  const src3After = await db.roomRental.findUniqueOrThrow({ where: { id: rental3.id } });
  assert.equal(src3After.checkedOutAt, null);
});
