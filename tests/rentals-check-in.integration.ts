import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/common/api-error.ts";
import { MILLISECONDS_PER_MINUTE } from "../src/common/constants/time.constants.ts";
import type { PrismaClient } from "../src/generated/prisma/client.ts";
import type { Transaction } from "../src/database/transaction.ts";
import { bookingCodeFor } from "../src/modules/bookings/bookings.public.ts";
import type { RoomRentalDto } from "../src/modules/rentals/rentals.schema.ts";
import { roomsTestDatabaseUrl } from "./support/rooms-test-database.ts";
import {
  login,
  requestJson,
  waitForLockPoint,
  withArmedTransactions,
} from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import { withClosedShift } from "./support/orders-fixture.ts";
import {
  RENTALS_STAFF_PASSWORD,
  seedRentalCatalog,
  seedRentalRecord,
  seedRentalRoom,
  seedRentalStaff,
} from "./support/rentals-fixture.ts";
import {
  gate,
  gatedSignal,
  signedBookingToken,
} from "./support/bookings-fixture.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const url = roomsTestDatabaseUrl(process.env.ROOMS_TEST_DATABASE_URL);
process.env.DATABASE_URL = url;
const GUEST_SECRET = "rentals-check-in-integration-test-key";
process.env.ROOM_BOOKING_SECRET = GUEST_SECRET;

const { createApp } = await import("../src/app.ts");
const { getPrisma } = await import("../src/database/prisma.ts");
const { checkInRoomBooking, startWalkInRental } = await import(
  "../src/modules/rentals/rentals.check-in.service.ts"
);

/** A fixed clinic hour inside the 07:00-23:00 Asia/Ho_Chi_Minh opening day. */
const WALK_IN_NOW = new Date("2026-12-20T10:10:00+07:00");
const RACE_NOW = new Date("2026-12-20T14:00:00+07:00");

function vn(date: string, time: string): Date {
  return new Date(`${date}T${time}+07:00`);
}

function offset(from: Date, minutes: number): Date {
  return new Date(from.getTime() + minutes * MILLISECONDS_PER_MINUTE);
}

function seedHeldBooking(
  db: PrismaClient,
  input: {
    roomId: number;
    startsAt: Date;
    endsAt: Date;
    phone: string;
    channel?: "ONLINE" | "STAFF_ASSISTED";
    email?: string | null;
    guestCount?: number;
  },
) {
  return db.roomBooking.create({
    data: {
      roomId: input.roomId,
      contactName: "Check-in Guest",
      phone: input.phone,
      email: input.email ?? null,
      channel: input.channel ?? "STAFF_ASSISTED",
      guestCount: input.guestCount ?? 2,
      expectedCheckinAt: input.startsAt,
      expectedCheckoutAt: input.endsAt,
      status: "HELD",
    },
  });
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

function expectHttpError(
  response: { status: number; body: { error?: { code?: string } } | null },
  status: number,
  code: string,
): void {
  assert.equal(response.status, status, JSON.stringify(response.body));
  assert.equal(response.body?.error?.code, code);
}

async function checkInAuditsFor(db: PrismaClient, rentalId: number) {
  const rows = await db.auditLog.findMany({
    where: { action: "ROOM_CHECKED_IN", entityType: "RoomRental" },
    orderBy: { id: "asc" },
  });
  return rows.filter(
    (row) => (row.entityKey as { id?: number } | null)?.id === rentalId,
  );
}

function readBooking(
  base: string,
  cookie: string,
  bookingId: number,
) {
  return requestJson(base, "GET", `/api/v1/bookings/${bookingId}`, cookie);
}

function postCheckIn(
  base: string,
  cookie: string | undefined,
  bookingId: number,
  body: unknown,
) {
  return requestJson(
    base,
    "POST",
    `/api/v1/bookings/${bookingId}/check-in`,
    cookie,
    body,
  );
}

/** Room-lock gate: the holder parks after acquiring the lock, the contender signals on entry. */
type RoomLockRace = {
  entered: number;
  firstLocked: () => void;
  secondEntered: () => void;
  gate: Promise<void>;
};

function armRoomLock(race: RoomLockRace) {
  return (tx: Transaction) =>
    new Proxy(tx, {
      get(target, property, receiver) {
        if (property !== "$queryRaw") return Reflect.get(target, property, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          const sql = strings.join("?");
          if (!/FROM study_rooms/i.test(sql) || !/FOR UPDATE/i.test(sql)) {
            return target.$queryRaw(strings, ...values);
          }
          race.entered += 1;
          if (race.entered === 2) race.secondEntered();
          const rows = await target.$queryRaw(strings, ...values);
          if (race.entered === 1) {
            race.firstLocked();
            await race.gate;
          }
          return rows;
        };
      },
    });
}

test("booked and walk-in check-in on isolated MySQL", async (context) => {
  const db = getPrisma();
  context.after(async () => {
    await db.$disconnect();
  });

  assert.equal(await db.roomBooking.count(), 0, "Integration target must be freshly migrated and empty");

  const { sales, nonSales } = await seedRentalStaff(db);
  const { shift } = await seedRentalCatalog(db, sales.id);
  const salesRole = await db.role.findUniqueOrThrow({
    where: { name: "SALES_STAFF" },
  });
  await db.employee.create({
    data: {
      username: "rental-sales-two",
      fullName: "Rental Sales Two",
      email: "rental-sales-two@example.test",
      passwordHash: sales.passwordHash,
      status: "ACTIVE",
      employeeRoles: { create: { roleId: salesRole.id } },
    },
  });

  const base = await serve(createApp(), context);
  const salesSession = await login(base, sales.username, RENTALS_STAFF_PASSWORD);
  const secondSalesSession = await login(base, "rental-sales-two", RENTALS_STAFF_PASSWORD);
  const nonSalesSession = await login(base, nonSales.username, RENTALS_STAFF_PASSWORD);
  const now = new Date();

  // --- 1. Booked check-in starts the stay, snapshots the price, and flips the booking ---
  const roomBooked = await seedRentalRoom(db, { code: "CK01", name: "Check-in Room 1" });
  const booking = await seedHeldBooking(db, {
    roomId: roomBooked.id,
    startsAt: offset(now, 10),
    endsAt: offset(now, 70),
    phone: "84900000101",
    guestCount: 2,
  });

  const before = await readBooking(base, salesSession.cookie, booking.id);
  assert.equal(before.status, 200, JSON.stringify(before.body));
  assert.deepEqual(before.body.allowedActions, ["CHECK_IN", "CANCEL"]);
  assert.equal(before.body.checkInBlocker, null);
  assert.equal(before.body.rental, null);

  const forbidden = await postCheckIn(base, nonSalesSession.cookie, booking.id, {
    guestCount: 2,
  });
  expectHttpError(forbidden, 403, "FORBIDDEN");

  const checkedIn = await postCheckIn(base, salesSession.cookie, booking.id, {
    guestCount: 3,
  });
  assert.equal(checkedIn.status, 201, JSON.stringify(checkedIn.body));
  const rental = checkedIn.body as RoomRentalDto;
  assert.equal(rental.status, "IN_USE");
  assert.equal(rental.checkInType, "BOOKED");
  assert.equal(rental.guestCount, 3);
  assert.deepEqual(rental.booking, {
    id: booking.id,
    code: bookingCodeFor(booking.id),
  });
  assert.equal(rental.contactName, "Check-in Guest");
  assert.equal(rental.phone, "84900000101");
  assert.equal(rental.expectedCheckoutAt, offset(now, 70).toISOString());
  assert.equal(rental.checkedOutAt, null);
  assert.equal(rental.order, null);
  assert.equal(rental.billing, null);
  assert.deepEqual(rental.snapshot, {
    hourlyRate: 80_000,
    minimumDurationMinutes: 60,
    roundingBlockMinutes: 15,
  });
  const checkedInSkew =
    Math.abs(Date.parse(rental.checkedInAt) - Date.now()) / MILLISECONDS_PER_MINUTE;
  assert.ok(checkedInSkew < 5, `checkedInAt uses the server clock (${checkedInSkew} min)`);

  const storedBooking = await db.roomBooking.findUniqueOrThrow({
    where: { id: booking.id },
  });
  assert.equal(storedBooking.status, "CHECKED_IN");
  const storedRental = await db.roomRental.findUniqueOrThrow({
    where: { id: rental.id },
  });
  assert.equal(storedRental.roomBookingId, booking.id);
  assert.equal(storedRental.contactName, null);
  assert.equal(storedRental.phone, null);
  assert.equal(storedRental.expectedCheckoutAt.toISOString(), offset(now, 70).toISOString());
  const audits = await checkInAuditsFor(db, rental.id);
  assert.equal(audits.length, 1);
  assert.equal((audits[0]?.details as { checkInType?: string }).checkInType, "BOOKED");
  assert.equal((audits[0]?.details as { roomBookingId?: number }).roomBookingId, booking.id);

  const after = await readBooking(base, salesSession.cookie, booking.id);
  assert.equal(after.body.status, "CHECKED_IN");
  assert.deepEqual(after.body.allowedActions, []);
  assert.equal(after.body.checkInBlocker, null);
  assert.deepEqual(after.body.rental, { id: rental.id, status: "IN_USE" });

  const repeated = await postCheckIn(base, salesSession.cookie, booking.id, {
    guestCount: 2,
  });
  expectHttpError(repeated, 409, "CHECK_IN_NOT_ALLOWED");

  // --- 2. Check-in window edges: 15 minutes early is open, 16 is early, past grace is no-show ---
  const roomEarly = await seedRentalRoom(db, { code: "CK02" });
  const tooEarly = await seedHeldBooking(db, {
    roomId: roomEarly.id,
    startsAt: offset(now, 16),
    endsAt: offset(now, 76),
    phone: "84900000102",
  });
  const earlyView = await readBooking(base, salesSession.cookie, tooEarly.id);
  assert.deepEqual(earlyView.body.allowedActions, ["CANCEL"]);
  assert.equal(earlyView.body.checkInBlocker, "TOO_EARLY");
  const earlyAttempt = await postCheckIn(base, salesSession.cookie, tooEarly.id, {
    guestCount: 2,
  });
  expectHttpError(earlyAttempt, 409, "CHECK_IN_NOT_ALLOWED");
  assert.equal(await db.roomRental.count({ where: { roomBookingId: tooEarly.id } }), 0);

  const roomInside = await seedRentalRoom(db, { code: "CK03" });
  const inside = await seedHeldBooking(db, {
    roomId: roomInside.id,
    startsAt: offset(now, 14),
    endsAt: offset(now, 74),
    phone: "84900000103",
  });
  const insideAttempt = await postCheckIn(base, salesSession.cookie, inside.id, {
    guestCount: 2,
  });
  assert.equal(insideAttempt.status, 201, JSON.stringify(insideAttempt.body));

  const roomExpired = await seedRentalRoom(db, { code: "CK04" });
  const expired = await seedHeldBooking(db, {
    roomId: roomExpired.id,
    startsAt: offset(now, -46),
    endsAt: offset(now, 30),
    phone: "84900000104",
  });
  const expiredView = await readBooking(base, salesSession.cookie, expired.id);
  assert.deepEqual(expiredView.body.allowedActions, ["CANCEL", "MARK_NO_SHOW"]);
  assert.equal(expiredView.body.checkInBlocker, null);
  const expiredAttempt = await postCheckIn(base, salesSession.cookie, expired.id, {
    guestCount: 2,
  });
  expectHttpError(expiredAttempt, 409, "CHECK_IN_NOT_ALLOWED");
  const noShow = await requestJson(
    base,
    "POST",
    `/api/v1/bookings/${expired.id}/no-show`,
    salesSession.cookie,
  );
  assert.equal(noShow.status, 200, JSON.stringify(noShow.body));
  assert.equal(noShow.body.status, "NO_SHOW");
  const noShowCheckIn = await postCheckIn(base, salesSession.cookie, expired.id, {
    guestCount: 2,
  });
  expectHttpError(noShowCheckIn, 409, "CHECK_IN_NOT_ALLOWED");

  // --- 3. Blocker priority: unavailable, occupied, not ready, capacity, then slot conflict ---
  const roomMaintenance = await seedRentalRoom(db, {
    code: "CK05",
    status: "MAINTENANCE",
  });
  const maintenanceBooking = await seedHeldBooking(db, {
    roomId: roomMaintenance.id,
    startsAt: offset(now, 10),
    endsAt: offset(now, 70),
    phone: "84900000105",
  });
  const maintenanceView = await readBooking(base, salesSession.cookie, maintenanceBooking.id);
  assert.equal(maintenanceView.body.checkInBlocker, "ROOM_UNAVAILABLE");
  const maintenanceAttempt = await postCheckIn(base, salesSession.cookie, maintenanceBooking.id, {
    guestCount: 2,
  });
  expectHttpError(maintenanceAttempt, 422, "ROOM_UNAVAILABLE");

  const roomOccupied = await seedRentalRoom(db, { code: "CK06" });
  await seedRentalRecord(db, {
    roomId: roomOccupied.id,
    contactName: "In Room",
    phone: "84900000106",
    checkedInAt: offset(now, -30),
    expectedCheckoutAt: offset(now, 30),
  });
  const occupiedBooking = await seedHeldBooking(db, {
    roomId: roomOccupied.id,
    startsAt: offset(now, 10),
    endsAt: offset(now, 70),
    phone: "84900000107",
  });
  const occupiedView = await readBooking(base, salesSession.cookie, occupiedBooking.id);
  assert.equal(occupiedView.body.checkInBlocker, "ROOM_OCCUPIED");
  const occupiedAttempt = await postCheckIn(base, salesSession.cookie, occupiedBooking.id, {
    guestCount: 2,
  });
  expectHttpError(occupiedAttempt, 409, "ROOM_OCCUPIED");

  const roomUnready = await seedRentalRoom(db, { code: "CK07" });
  await seedRentalRecord(db, {
    roomId: roomUnready.id,
    contactName: "Waiting Ready",
    phone: "84900000108",
    checkedInAt: offset(now, -60),
    expectedCheckoutAt: offset(now, 20),
    checkedOutAt: offset(now, -10),
    amount: 80_000,
  });
  const unreadyBooking = await seedHeldBooking(db, {
    roomId: roomUnready.id,
    startsAt: offset(now, 10),
    endsAt: offset(now, 70),
    phone: "84900000109",
  });
  const unreadyView = await readBooking(base, salesSession.cookie, unreadyBooking.id);
  assert.equal(unreadyView.body.checkInBlocker, "ROOM_NOT_READY");
  const unreadyAttempt = await postCheckIn(base, salesSession.cookie, unreadyBooking.id, {
    guestCount: 2,
  });
  expectHttpError(unreadyAttempt, 409, "ROOM_NOT_READY");

  const roomSmall = await seedRentalRoom(db, { code: "CK08", capacity: 2 });
  const smallBooking = await seedHeldBooking(db, {
    roomId: roomSmall.id,
    startsAt: offset(now, 10),
    endsAt: offset(now, 70),
    phone: "84900000110",
  });
  const capacityAttempt = await postCheckIn(base, salesSession.cookie, smallBooking.id, {
    guestCount: 3,
  });
  expectHttpError(capacityAttempt, 409, "ROOM_CAPACITY_EXCEEDED");

  const roomConflict = await seedRentalRoom(db, { code: "CK09" });
  const targetBooking = await seedHeldBooking(db, {
    roomId: roomConflict.id,
    startsAt: offset(now, 10),
    endsAt: offset(now, 70),
    phone: "84900000111",
  });
  await seedHeldBooking(db, {
    roomId: roomConflict.id,
    startsAt: offset(now, 5),
    endsAt: offset(now, 40),
    phone: "84900000112",
  });
  const conflictView = await readBooking(base, salesSession.cookie, targetBooking.id);
  assert.equal(conflictView.body.checkInBlocker, "SLOT_CONFLICT");
  const conflictAttempt = await postCheckIn(base, salesSession.cookie, targetBooking.id, {
    guestCount: 2,
  });
  expectHttpError(conflictAttempt, 409, "SLOT_CONFLICT");

  // --- 4. Snapshot isolation: a later room price edit never changes the checked-in stay ---
  const roomSnapshot = await seedRentalRoom(db, { code: "CK10" });
  const snapshotBooking = await seedHeldBooking(db, {
    roomId: roomSnapshot.id,
    startsAt: offset(now, 10),
    endsAt: offset(now, 70),
    phone: "84900000113",
  });
  const snapshotCheckIn = await postCheckIn(base, salesSession.cookie, snapshotBooking.id, {
    guestCount: 2,
  });
  assert.equal(snapshotCheckIn.status, 201, JSON.stringify(snapshotCheckIn.body));
  await db.studyRoom.update({
    where: { id: roomSnapshot.id },
    data: { hourlyRate: 100_000, minimumDurationMinutes: 30 },
  });
  const snapshotDetail = await requestJson(
    base,
    "GET",
    `/api/v1/room-rentals/${snapshotCheckIn.body.id}`,
    salesSession.cookie,
  );
  assert.equal(snapshotDetail.status, 200);
  assert.deepEqual(snapshotDetail.body.snapshot, {
    hourlyRate: 80_000,
    minimumDurationMinutes: 60,
    roundingBlockMinutes: 15,
  });

  // --- 5. Walk-in check-in: contact, clock window, room state, and no order ---
  const roomWalkIn = await seedRentalRoom(db, { code: "CK11" });
  const walkInInput = {
    roomId: roomWalkIn.id,
    expectedCheckoutAt: vn("2026-12-20", "11:00").toISOString(),
    contactName: "Walk-in Guest",
    phone: "090 123 4567",
    guestCount: 2,
  };
  const walkIn = await startWalkInRental(
    salesSession.token,
    walkInInput,
    WALK_IN_NOW,
  );
  assert.equal(walkIn.status, "IN_USE");
  assert.equal(walkIn.checkInType, "WALK_IN");
  assert.equal(walkIn.booking, null);
  assert.equal(walkIn.contactName, "Walk-in Guest");
  assert.equal(walkIn.phone, "84901234567");
  assert.equal(walkIn.checkedInAt, WALK_IN_NOW.toISOString());
  assert.equal(walkIn.expectedCheckoutAt, vn("2026-12-20", "11:00").toISOString());
  assert.deepEqual(walkIn.snapshot, {
    hourlyRate: 80_000,
    minimumDurationMinutes: 60,
    roundingBlockMinutes: 15,
  });
  assert.equal(walkIn.order, null);
  const walkInAudits = await checkInAuditsFor(db, walkIn.id);
  assert.equal(walkInAudits.length, 1);
  assert.equal((walkInAudits[0]?.details as { checkInType?: string }).checkInType, "WALK_IN");

  const invalidWalkIns = [
    { label: "off grid", now: WALK_IN_NOW, at: offset(WALK_IN_NOW, 7) },
    { label: "not after now", now: WALK_IN_NOW, at: vn("2026-12-20", "09:30") },
    { label: "after closing", now: WALK_IN_NOW, at: vn("2026-12-20", "23:30") },
    { label: "before opening", now: vn("2026-12-20", "06:50"), at: vn("2026-12-20", "07:30") },
    { label: "after closing now", now: vn("2026-12-20", "23:10"), at: vn("2026-12-20", "23:00") },
  ];
  for (const [index, invalid] of invalidWalkIns.entries()) {
    // Sequential setup shares one test database connection and keeps room codes unique.
    const invalidRoom = await seedRentalRoom(db, { code: `CKX${index}` }); // NOSONAR
    await expectApiError(
      startWalkInRental(
        salesSession.token,
        {
          ...walkInInput,
          roomId: invalidRoom.id,
          expectedCheckoutAt: invalid.at.toISOString(),
        },
        invalid.now,
      ),
      400,
      "INVALID_TIME_RANGE",
    );
  }
  await expectApiError(
    startWalkInRental(
      salesSession.token,
      { ...walkInInput, phone: "call-me" },
      WALK_IN_NOW,
    ),
    400,
    "INVALID_INPUT",
  );

  const walkInSmall = await seedRentalRoom(db, { code: "CK12", capacity: 2 });
  await expectApiError(
    startWalkInRental(
      salesSession.token,
      { ...walkInInput, roomId: walkInSmall.id, guestCount: 3 },
      WALK_IN_NOW,
    ),
    409,
    "ROOM_CAPACITY_EXCEEDED",
  );

  const walkInOccupied = await seedRentalRoom(db, { code: "CK13" });
  await seedRentalRecord(db, {
    roomId: walkInOccupied.id,
    contactName: "Busy Guest",
    phone: "84900000114",
    checkedInAt: offset(WALK_IN_NOW, -20),
    expectedCheckoutAt: offset(WALK_IN_NOW, 40),
  });
  await expectApiError(
    startWalkInRental(
      salesSession.token,
      { ...walkInInput, roomId: walkInOccupied.id },
      WALK_IN_NOW,
    ),
    409,
    "ROOM_OCCUPIED",
  );

  const walkInUnready = await seedRentalRoom(db, { code: "CK14" });
  await seedRentalRecord(db, {
    roomId: walkInUnready.id,
    contactName: "Unready Guest",
    phone: "84900000115",
    checkedInAt: offset(WALK_IN_NOW, -60),
    expectedCheckoutAt: offset(WALK_IN_NOW, 20),
    checkedOutAt: offset(WALK_IN_NOW, -10),
    amount: 80_000,
  });
  await expectApiError(
    startWalkInRental(
      salesSession.token,
      { ...walkInInput, roomId: walkInUnready.id },
      WALK_IN_NOW,
    ),
    409,
    "ROOM_NOT_READY",
  );

  const walkInMaintenance = await seedRentalRoom(db, {
    code: "CK15",
    status: "MAINTENANCE",
  });
  await expectApiError(
    startWalkInRental(
      salesSession.token,
      { ...walkInInput, roomId: walkInMaintenance.id },
      WALK_IN_NOW,
    ),
    422,
    "ROOM_UNAVAILABLE",
  );

  const walkInConflict = await seedRentalRoom(db, { code: "CK16" });
  await seedHeldBooking(db, {
    roomId: walkInConflict.id,
    startsAt: offset(WALK_IN_NOW, -10),
    endsAt: offset(WALK_IN_NOW, 30),
    phone: "84900000116",
  });
  await expectApiError(
    startWalkInRental(
      salesSession.token,
      { ...walkInInput, roomId: walkInConflict.id },
      WALK_IN_NOW,
    ),
    409,
    "SLOT_CONFLICT",
  );

  // --- 6. An open cashier shift is required for both check-in paths ---
  const roomShift = await seedRentalRoom(db, { code: "CK17" });
  const roomClosedShift = await seedRentalRoom(db, { code: "CK18" });
  const shiftBooking = await seedHeldBooking(db, {
    roomId: roomShift.id,
    startsAt: offset(new Date(), 10),
    endsAt: offset(new Date(), 70),
    phone: "84900000117",
  });
  await withClosedShift(db, shift.id, async () => {
    const closedShiftCheckIn = await postCheckIn(
      base,
      salesSession.cookie,
      shiftBooking.id,
      { guestCount: 2 },
    );
    expectHttpError(closedShiftCheckIn, 409, "SHIFT_NOT_OPEN");
    await expectApiError(
      startWalkInRental(
        salesSession.token,
        { ...walkInInput, roomId: roomClosedShift.id },
        WALK_IN_NOW,
      ),
      409,
      "SHIFT_NOT_OPEN",
    );
  });

  // --- 7. Additive booking fields: staff see eligibility, guests always see nulls ---
  const roomGuest = await seedRentalRoom(db, { code: "CK19" });
  const guestEmail = "check-in-guest@example.test";
  const guestBooking = await seedHeldBooking(db, {
    roomId: roomGuest.id,
    startsAt: offset(new Date(), 10),
    endsAt: offset(new Date(), 70),
    phone: "84900000119",
    channel: "ONLINE",
    email: guestEmail,
  });
  const staffGuestView = await readBooking(base, salesSession.cookie, guestBooking.id);
  assert.deepEqual(staffGuestView.body.allowedActions, ["CHECK_IN", "CANCEL"]);
  assert.equal(staffGuestView.body.rental, null);

  const guestToken = signedBookingToken(guestEmail, Date.now() + 60_000, GUEST_SECRET);
  const guestLookup = await fetch(`${base}/api/v1/public/room-bookings/lookup`, {
    method: "POST",
    headers: { authorization: `Bearer ${guestToken}` },
  });
  assert.equal(guestLookup.status, 200);
  const guestBody = (await guestLookup.json()) as {
    bookings: Record<string, unknown>[];
  };
  const guestItem = guestBody.bookings.find(
    (item) => item.bookingCode === bookingCodeFor(guestBooking.id),
  );
  assert.ok(guestItem, "guest lookup returns the booking");
  assert.equal(guestItem.checkInBlocker, null);
  assert.equal(guestItem.rental, null);
  assert.equal("allowedActions" in guestItem, false);
  assert.equal("contactName" in guestItem, false);

  const guestCheckIn = await postCheckIn(base, salesSession.cookie, guestBooking.id, {
    guestCount: 2,
  });
  assert.equal(guestCheckIn.status, 201, JSON.stringify(guestCheckIn.body));
  const staffAfterGuest = await readBooking(base, salesSession.cookie, guestBooking.id);
  assert.deepEqual(staffAfterGuest.body.allowedActions, []);
  assert.deepEqual(staffAfterGuest.body.rental, {
    id: guestCheckIn.body.id,
    status: "IN_USE",
  });

  // --- 8. Concurrent check-in and walk-in on one room serialize on the room row lock ---
  const roomRace = await seedRentalRoom(db, { code: "CK20" });
  const raceBooking = await seedHeldBooking(db, {
    roomId: roomRace.id,
    startsAt: RACE_NOW,
    endsAt: offset(RACE_NOW, 60),
    phone: "84900000120",
  });
  const firstLocked = gatedSignal();
  const secondEntered = gatedSignal();
  const writeGate = gate();
  const race: RoomLockRace = {
    entered: 0,
    firstLocked: firstLocked.signal,
    secondEntered: secondEntered.signal,
    gate: writeGate.opened,
  };
  let checkInWorker: Promise<RoomRentalDto> | undefined;
  let walkInWorker: Promise<RoomRentalDto> | undefined;
  try {
    await withArmedTransactions(armRoomLock(race), async () => {
      checkInWorker = checkInRoomBooking(
        salesSession.token,
        raceBooking.id,
        { guestCount: 2 },
        RACE_NOW,
      );
      await waitForLockPoint(firstLocked.reached, checkInWorker, "booked check-in room lock");
      walkInWorker = startWalkInRental(
        secondSalesSession.token,
        {
          roomId: roomRace.id,
          expectedCheckoutAt: offset(RACE_NOW, 60).toISOString(),
          contactName: "Race Walk-in",
          phone: "84900000121",
          guestCount: 2,
        },
        RACE_NOW,
      );
      await waitForLockPoint(secondEntered.reached, walkInWorker, "walk-in room lock wait");
    });
  } finally {
    writeGate.release();
  }
  const raceResults = await Promise.allSettled([
    checkInWorker as Promise<RoomRentalDto>,
    walkInWorker as Promise<RoomRentalDto>,
  ]);
  assert.equal(race.entered, 2);
  assert.equal(raceResults[0]?.status, "fulfilled");
  const loser = raceResults[1];
  assert.equal(loser?.status, "rejected");
  const loserReason = (loser as PromiseRejectedResult).reason as ApiError;
  assert.equal(loserReason.status, 409);
  assert.equal(loserReason.code, "ROOM_OCCUPIED");
  assert.equal(await db.roomRental.count({ where: { roomId: roomRace.id } }), 1);

  const snapshotRoom = await seedRentalRoom(db, { code: "CISNAP" });
  const snapshotTime = new Date();
  const concurrentBooking = await seedHeldBooking(db, {
    roomId: snapshotRoom.id,
    startsAt: snapshotTime,
    endsAt: offset(snapshotTime, 60),
    phone: "84900000122",
  });
  const bookingRead = gatedSignal();
  const detailGate = gate();
  await withArmedTransactions((tx) => new Proxy(tx, {
    get(target, property, receiver) {
      if (property !== "roomBooking") return Reflect.get(target, property, receiver);
      const delegate = target.roomBooking;
      return new Proxy(delegate, {
        get(model, method, modelReceiver) {
          if (method !== "findUnique") return Reflect.get(model, method, modelReceiver);
          return async (query: Parameters<typeof model.findUnique>[0]) => {
            const row = await model.findUnique(query);
            if (query.where.id === concurrentBooking.id && query.select?.room) {
              bookingRead.signal();
              await detailGate.opened;
            }
            return row;
          };
        },
      });
    },
  }), async () => {
    const detail = readBooking(base, salesSession.cookie, concurrentBooking.id);
    try {
      await waitForLockPoint(bookingRead.reached, detail, "booking detail before check-in");
      await checkInRoomBooking(
        secondSalesSession.token,
        concurrentBooking.id,
        { guestCount: 2 },
        snapshotTime,
      );
    } finally {
      detailGate.release();
      await Promise.allSettled([detail]);
    }
    const beforeCheckIn = await detail;
    assert.equal(beforeCheckIn.status, 200);
    assert.equal(beforeCheckIn.body.status, "HELD");
    assert.equal(beforeCheckIn.body.rental, null);
    assert.ok(beforeCheckIn.body.allowedActions.includes("CHECK_IN"));
  });
  const afterCheckIn = await readBooking(base, salesSession.cookie, concurrentBooking.id);
  assert.equal(afterCheckIn.status, 200);
  assert.equal(afterCheckIn.body.status, "CHECKED_IN");
  assert.equal(afterCheckIn.body.rental.status, "IN_USE");
});
