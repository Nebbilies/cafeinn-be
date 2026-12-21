import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { MILLISECONDS_PER_DAY } from "../src/common/constants/time.constants.ts";
import type { getPrisma as getPrismaClient } from "../src/database/prisma.ts";
import type { Transaction } from "../src/database/transaction.ts";
import { roomRentalDto } from "../src/modules/rentals/rentals.schema.ts";
import { vietnamDate } from "../src/common/utils/time-interval.ts";
import {
  login,
  requestJson,
  waitForLockPoint,
  withArmedTransactions,
} from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import { gate, gatedSignal } from "./support/bookings-fixture.ts";
import { roomsTestDatabaseUrl } from "./support/rooms-test-database.ts";
import {
  linkRentalToOrder,
  RENTALS_STAFF_PASSWORD,
  seedOrder,
  seedRentalCatalog,
  seedRentalRecord,
  seedRentalRoom,
  seedRentalStaff,
} from "./support/rentals-fixture.ts";

const url = roomsTestDatabaseUrl(process.env.ROOMS_TEST_DATABASE_URL);
process.env.DATABASE_URL = url;

const { createApp } = await import("../src/app.ts");
const { getPrisma } = await import("../src/database/prisma.ts");

type RentalDatabase = ReturnType<typeof getPrismaClient>;

const EXTEND_LEASE_DAYS = 2;

function extensionAudits(db: RentalDatabase, rentalId: number) {
  return db.auditLog.findMany({
    where: {
      action: "ROOM_EXTENDED",
      entityType: "RoomRental",
      entityKey: { path: "$.id", equals: rentalId },
    },
    orderBy: { id: "asc" },
  });
}

function extendRequest(
  base: string,
  cookie: string,
  rentalId: number,
  expectedCheckoutAt: Date,
  reason?: string,
) {
  return requestJson(
    base,
    "POST",
    `/api/v1/room-rentals/${rentalId}/extend`,
    cookie,
    {
      expectedCheckoutAt: expectedCheckoutAt.toISOString(),
      ...(reason === undefined ? {} : { reason }),
    },
  );
}

function bookingRequest(
  base: string,
  cookie: string,
  roomId: number,
  date: string,
  startTime: string,
  endTime: string,
) {
  return requestJson(base, "POST", "/api/v1/bookings", cookie, {
    roomId,
    contactName: "Race Booking Guest",
    phone: "0900009999",
    guestCount: 1,
    date,
    startTime,
    endTime,
  });
}

async function expectExtendError(
  base: string,
  cookie: string,
  rentalId: number,
  target: Date,
  status: number,
  code: string,
) {
  const response = await extendRequest(base, cookie, rentalId, target);
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.equal(response.body.error.code, code);
}

function isStudyRoomLockQuery(strings: TemplateStringsArray) {
  const rendered = strings.join("?");
  return rendered.includes("study_rooms") && /\bFOR\s+UPDATE\b/i.test(rendered);
}

type RoomLockRace = {
  armed: boolean;
  acquired: () => void;
  dispatched: () => void;
  completed: () => void;
  gate: Promise<void>;
};

function armRoomLock(race: RoomLockRace) {
  return (tx: Transaction): Transaction =>
    new Proxy(tx, {
      get(target, property, receiver) {
        if (property !== "$queryRaw") return Reflect.get(target, property, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (!isStudyRoomLockQuery(strings)) {
            return target.$queryRaw(strings, ...values);
          }
          if (!race.armed) {
            race.armed = true;
            const rows = await target.$queryRaw(strings, ...values);
            race.acquired();
            await race.gate;
            return rows;
          }
          const pending = target.$queryRaw(strings, ...values);
          race.dispatched();
          try {
            return await pending;
          } finally {
            race.completed();
          }
        };
      },
    });
}

/**
 * Runs two workers with the first parked while it holds the real study-room
 * row lock. The contender is proven blocked while the lock is held, then the
 * gate is released and both started workers are settled in `finally`.
 */
async function raceOnRoomLock<T>(
  label: string,
  startFirst: () => Promise<T>,
  startSecond: () => Promise<T>,
): Promise<[T, T]> {
  const acquired = gatedSignal();
  const dispatched = gatedSignal();
  const completed = gatedSignal();
  const roomGate = gate();
  const race: RoomLockRace = {
    armed: false,
    acquired: acquired.signal,
    dispatched: dispatched.signal,
    completed: completed.signal,
    gate: roomGate.opened,
  };
  let first: Promise<T> | undefined;
  let second: Promise<T> | undefined;
  let failure: unknown;
  let results: [T, T] | undefined;
  try {
    await withArmedTransactions(armRoomLock(race), async () => {
      first = startFirst();
      await waitForLockPoint(acquired.reached, first, `${label} first worker`);
      second = startSecond();
      await waitForLockPoint(dispatched.reached, second, `${label} second worker`);
      const contended = await Promise.race([
        completed.reached.then(() => "completed" as const),
        second.then(
          () => "settled" as const,
          () => "settled" as const,
        ),
        delay(750, "blocked" as const, { ref: false }),
      ]);
      assert.equal(
        contended,
        "blocked",
        `${label}: the contender must wait on the study-room row lock`,
      );
    });
  } catch (error) {
    failure = error;
  } finally {
    roomGate.release();
    const workers = [first, second].filter(
      (worker): worker is Promise<T> => worker !== undefined,
    );
    const settled = await Promise.allSettled(workers);
    if (failure === undefined) {
      if (settled.length !== 2) {
        failure = new Error(`${label} workers were not started`);
      } else if (settled[0].status === "rejected") {
        failure = settled[0].reason;
      } else if (settled[1].status === "rejected") {
        failure = settled[1].reason;
      } else {
        results = [settled[0].value, settled[1].value];
      }
    }
  }
  if (failure !== undefined) throw failure;
  if (results === undefined) throw new Error(`${label} workers were not started`);
  return results;
}

test("active rental extension preserves snapshot, audits changes, and serializes with booking creation", async (context) => {
  const db = getPrisma();
  context.after(async () => {
    await db.$disconnect();
  });

  const { sales, nonSales } = await seedRentalStaff(db);
  const { shift } = await seedRentalCatalog(db, sales.id);
  const base = await serve(createApp(), context);
  const salesSession = await login(base, sales.username, RENTALS_STAFF_PASSWORD);
  const nonSalesSession = await login(
    base,
    nonSales.username,
    RENTALS_STAFF_PASSWORD,
  );

  // Use a future Vietnam business date so the real server clock stays inside
  // the rental's check-in day regardless of the test machine's local time.
  const day = vietnamDate(new Date(Date.now() + EXTEND_LEASE_DAYS * MILLISECONDS_PER_DAY));
  const vn = (time: string, date = day) =>
    new Date(`${date}T${time}+07:00`);

  // 1. Authorization, missing rental, and non-IN_USE states.
  const roomMain = await seedRentalRoom(db, { code: "EX01" });
  const rentalMain = await seedRentalRecord(db, {
    roomId: roomMain.id,
    contactName: "Extend Guest",
    phone: "0900000001",
    guestCount: 2,
    checkedInAt: vn("10:00:00"),
    expectedCheckoutAt: vn("12:00:00"),
    hourlyRate: 95_000,
    minimumDurationMinutes: 45,
    roundingMinutes: 20,
  });
  const order = await seedOrder(db, {
    shiftId: shift.id,
    roomRentalId: rentalMain.id,
    totalAmount: 150_000,
  });
  await linkRentalToOrder(db, rentalMain.id, order.id);

  const forbidden = await extendRequest(
    base,
    nonSalesSession.cookie,
    rentalMain.id,
    vn("12:30:00"),
  );
  assert.equal(forbidden.status, 403);
  assert.equal(forbidden.body.error.code, "FORBIDDEN");

  const missing = await extendRequest(
    base,
    salesSession.cookie,
    999_999,
    vn("12:30:00"),
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "RENTAL_NOT_FOUND");

  const roomCheckedOut = await seedRentalRoom(db, { code: "EX02" });
  const rentalCheckedOut = await seedRentalRecord(db, {
    roomId: roomCheckedOut.id,
    contactName: "Checked Out Guest",
    phone: "0900000001",
    checkedInAt: vn("10:00:00"),
    expectedCheckoutAt: vn("12:00:00"),
    checkedOutAt: vn("11:00:00"),
    amount: 80_000,
  });
  await expectExtendError(
    base,
    salesSession.cookie,
    rentalCheckedOut.id,
    vn("12:30:00"),
    409,
    "RENTAL_NOT_IN_USE",
  );

  const roomCompleted = await seedRentalRoom(db, { code: "EX03" });
  const rentalCompleted = await seedRentalRecord(db, {
    roomId: roomCompleted.id,
    contactName: "Completed Guest",
    phone: "0900000001",
    checkedInAt: vn("10:00:00"),
    expectedCheckoutAt: vn("12:00:00"),
    checkedOutAt: vn("11:00:00"),
    readyConfirmedAt: vn("11:10:00"),
    amount: 80_000,
  });
  await expectExtendError(
    base,
    salesSession.cookie,
    rentalCompleted.id,
    vn("12:30:00"),
    409,
    "RENTAL_NOT_IN_USE",
  );

  // 2. Grid, closing, and past violations leave the rental untouched.
  await expectExtendError(
    base,
    salesSession.cookie,
    rentalMain.id,
    vn("12:15:00"),
    400,
    "INVALID_EXTENSION",
  );
  await expectExtendError(
    base,
    salesSession.cookie,
    rentalMain.id,
    vn("23:30:00"),
    400,
    "INVALID_EXTENSION",
  );
  await expectExtendError(
    base,
    salesSession.cookie,
    rentalMain.id,
    vn("12:00:00", "2020-01-01"),
    400,
    "INVALID_EXTENSION",
  );
  const unchangedMain = await db.roomRental.findUniqueOrThrow({
    where: { id: rentalMain.id },
  });
  assert.equal(
    unchangedMain.expectedCheckoutAt.toISOString(),
    vn("12:00:00").toISOString(),
  );
  assert.equal((await extensionAudits(db, rentalMain.id)).length, 0);

  // 3. +30 extension with trimmed reason, then -30 shortening without one.
  const extendedResponse = await extendRequest(
    base,
    salesSession.cookie,
    rentalMain.id,
    vn("12:30:00"),
    "  Guest needs 30 more minutes  ",
  );
  assert.equal(extendedResponse.status, 200, JSON.stringify(extendedResponse.body));
  const extendedDto = roomRentalDto.parse(extendedResponse.body);
  assert.equal(extendedDto.id, rentalMain.id);
  assert.equal(extendedDto.expectedCheckoutAt, vn("12:30:00").toISOString());
  assert.equal(extendedDto.checkedInAt, vn("10:00:00").toISOString());
  assert.equal(extendedDto.status, "IN_USE");
  assert.equal(extendedDto.checkedOutAt, null);
  assert.deepEqual(extendedDto.snapshot, {
    hourlyRate: 95_000,
    minimumDurationMinutes: 45,
    roundingBlockMinutes: 20,
  });

  const rowAfterExtend = await db.roomRental.findUniqueOrThrow({
    where: { id: rentalMain.id },
  });
  assert.equal(
    rowAfterExtend.expectedCheckoutAt.toISOString(),
    vn("12:30:00").toISOString(),
  );
  assert.equal(
    rowAfterExtend.checkedInAt.toISOString(),
    vn("10:00:00").toISOString(),
  );
  assert.equal(rowAfterExtend.hourlyRate, 95_000);
  assert.equal(rowAfterExtend.minimumDurationMinutes, 45);
  assert.equal(rowAfterExtend.roundingMinutes, 20);
  assert.equal(rowAfterExtend.amount, null);
  assert.equal(rowAfterExtend.checkedOutAt, null);
  const unchangedOrder = await db.order.findUniqueOrThrow({
    where: { id: order.id },
    select: { totalAmount: true, status: true },
  });
  assert.deepEqual(unchangedOrder, { totalAmount: 150_000, status: "OPEN" });

  const auditsAfterExtend = await extensionAudits(db, rentalMain.id);
  assert.equal(auditsAfterExtend.length, 1);
  const extendAudit = auditsAfterExtend[0];
  assert.ok(extendAudit);
  assert.equal(extendAudit.employeeId, sales.id);
  assert.equal(extendAudit.entityType, "RoomRental");
  assert.deepEqual(extendAudit.entityKey, { id: rentalMain.id });
  assert.deepEqual(extendAudit.details, {
    oldExpectedCheckout: vn("12:00:00").toISOString(),
    newExpectedCheckout: vn("12:30:00").toISOString(),
    reason: "Guest needs 30 more minutes",
  });

  const shortenedResponse = await extendRequest(
    base,
    salesSession.cookie,
    rentalMain.id,
    vn("12:00:00"),
  );
  assert.equal(shortenedResponse.status, 200, JSON.stringify(shortenedResponse.body));
  const shortenedDto = roomRentalDto.parse(shortenedResponse.body);
  assert.equal(shortenedDto.expectedCheckoutAt, vn("12:00:00").toISOString());
  assert.deepEqual(shortenedDto.snapshot, extendedDto.snapshot);
  const auditsAfterShorten = await extensionAudits(db, rentalMain.id);
  assert.equal(auditsAfterShorten.length, 2);
  assert.deepEqual(auditsAfterShorten[1]?.details, {
    oldExpectedCheckout: vn("12:30:00").toISOString(),
    newExpectedCheckout: vn("12:00:00").toISOString(),
  });

  // 4. Closing time 23:00 itself is allowed.
  const roomClosing = await seedRentalRoom(db, { code: "EX04" });
  const rentalClosing = await seedRentalRecord(db, {
    roomId: roomClosing.id,
    contactName: "Closing Guest",
    phone: "0900000001",
    checkedInAt: vn("10:00:00"),
    expectedCheckoutAt: vn("20:00:00"),
  });
  const atClosing = await extendRequest(
    base,
    salesSession.cookie,
    rentalClosing.id,
    vn("23:00:00"),
  );
  assert.equal(atClosing.status, 200, JSON.stringify(atClosing.body));
  assert.equal(
    roomRentalDto.parse(atClosing.body).expectedCheckoutAt,
    vn("23:00:00").toISOString(),
  );

  // 5. Adjacent HELD booking touching the new end is allowed; overlapping is refused.
  const roomAdjacent = await seedRentalRoom(db, { code: "EX05" });
  const rentalAdjacent = await seedRentalRecord(db, {
    roomId: roomAdjacent.id,
    contactName: "Adjacent Guest",
    phone: "0900000002",
    checkedInAt: vn("10:00:00"),
    expectedCheckoutAt: vn("12:00:00"),
  });
  await db.roomBooking.create({
    data: {
      roomId: roomAdjacent.id,
      contactName: "Adjacent Booking",
      phone: "0900000003",
      channel: "STAFF_ASSISTED",
      guestCount: 1,
      expectedCheckinAt: vn("12:30:00"),
      expectedCheckoutAt: vn("13:30:00"),
      status: "HELD",
    },
  });
  const adjacentResponse = await extendRequest(
    base,
    salesSession.cookie,
    rentalAdjacent.id,
    vn("12:30:00"),
  );
  assert.equal(adjacentResponse.status, 200, JSON.stringify(adjacentResponse.body));
  assert.equal(
    roomRentalDto.parse(adjacentResponse.body).expectedCheckoutAt,
    vn("12:30:00").toISOString(),
  );

  const roomOverlap = await seedRentalRoom(db, { code: "EX06" });
  const rentalOverlap = await seedRentalRecord(db, {
    roomId: roomOverlap.id,
    contactName: "Overlap Guest",
    phone: "0900000004",
    checkedInAt: vn("10:00:00"),
    expectedCheckoutAt: vn("12:00:00"),
  });
  await db.roomBooking.create({
    data: {
      roomId: roomOverlap.id,
      contactName: "Overlap Booking",
      phone: "0900000005",
      channel: "STAFF_ASSISTED",
      guestCount: 1,
      expectedCheckinAt: vn("12:00:00"),
      expectedCheckoutAt: vn("13:00:00"),
      status: "HELD",
    },
  });
  await expectExtendError(
    base,
    salesSession.cookie,
    rentalOverlap.id,
    vn("12:30:00"),
    409,
    "SLOT_CONFLICT",
  );
  const overlapRow = await db.roomRental.findUniqueOrThrow({
    where: { id: rentalOverlap.id },
  });
  assert.equal(
    overlapRow.expectedCheckoutAt.toISOString(),
    vn("12:00:00").toISOString(),
  );
  assert.equal((await extensionAudits(db, rentalOverlap.id)).length, 0);

  // 6. Another unready rental on the room also blocks the extension.
  const roomUnready = await seedRentalRoom(db, { code: "EX07" });
  const rentalUnreadyOwn = await seedRentalRecord(db, {
    roomId: roomUnready.id,
    contactName: "Active Guest",
    phone: "0900000006",
    checkedInAt: vn("10:00:00"),
    expectedCheckoutAt: vn("12:00:00"),
  });
  await seedRentalRecord(db, {
    roomId: roomUnready.id,
    contactName: "Unready Guest",
    phone: "0900000007",
    checkedInAt: vn("12:00:00"),
    expectedCheckoutAt: vn("12:30:00"),
    checkedOutAt: vn("12:20:00"),
    amount: 80_000,
  });
  await expectExtendError(
    base,
    salesSession.cookie,
    rentalUnreadyOwn.id,
    vn("12:30:00"),
    409,
    "SLOT_CONFLICT",
  );

  // 7. Gated concurrency: extension locks the room first, booking creation waits.
  const roomRaceExtend = await seedRentalRoom(db, { code: "EX08" });
  const rentalRaceExtend = await seedRentalRecord(db, {
    roomId: roomRaceExtend.id,
    contactName: "Race Extend Guest",
    phone: "0900000008",
    checkedInAt: vn("10:00:00"),
    expectedCheckoutAt: vn("12:00:00"),
  });
  const [extendFirst, bookingSecond] = await raceOnRoomLock(
    "extension vs booking creation (extension first)",
    () =>
      extendRequest(
        base,
        salesSession.cookie,
        rentalRaceExtend.id,
        vn("12:30:00"),
      ),
    () =>
      bookingRequest(
        base,
        nonSalesSession.cookie,
        roomRaceExtend.id,
        day,
        "12:00",
        "12:30",
      ),
  );
  assert.equal(extendFirst.status, 200, JSON.stringify(extendFirst.body));
  assert.equal(
    roomRentalDto.parse(extendFirst.body).expectedCheckoutAt,
    vn("12:30:00").toISOString(),
  );
  assert.equal(bookingSecond.status, 409);
  assert.equal(bookingSecond.body.error.code, "BOOKING_SLOT_TAKEN");
  assert.equal(
    await db.roomBooking.count({
      where: { roomId: roomRaceExtend.id, status: "HELD" },
    }),
    0,
  );

  // 8. Gated concurrency: booking creation locks the room first, extension waits and conflicts.
  const roomRaceBook = await seedRentalRoom(db, { code: "EX09" });
  const rentalRaceBook = await seedRentalRecord(db, {
    roomId: roomRaceBook.id,
    contactName: "Race Booking Guest",
    phone: "0900000009",
    checkedInAt: vn("10:00:00"),
    expectedCheckoutAt: vn("12:00:00"),
  });
  const [bookingFirst, extendSecond] = await raceOnRoomLock(
    "extension vs booking creation (booking first)",
    () =>
      bookingRequest(
        base,
        nonSalesSession.cookie,
        roomRaceBook.id,
        day,
        "12:00",
        "12:30",
      ),
    () =>
      extendRequest(
        base,
        salesSession.cookie,
        rentalRaceBook.id,
        vn("12:30:00"),
      ),
  );
  assert.equal(bookingFirst.status, 201, JSON.stringify(bookingFirst.body));
  assert.equal(extendSecond.status, 409);
  assert.equal(extendSecond.body.error.code, "SLOT_CONFLICT");
  const raceBookRow = await db.roomRental.findUniqueOrThrow({
    where: { id: rentalRaceBook.id },
  });
  assert.equal(
    raceBookRow.expectedCheckoutAt.toISOString(),
    vn("12:00:00").toISOString(),
  );
  assert.equal((await extensionAudits(db, rentalRaceBook.id)).length, 0);
  assert.equal(
    await db.roomBooking.count({
      where: { roomId: roomRaceBook.id, status: "HELD" },
    }),
    1,
  );
});
