import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import test from "node:test";
import mariadb, { type Connection } from "mariadb";
import { createApp } from "../src/app.ts";
import { createDatabaseOptions } from "../src/database/connection-options.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { transaction } from "../src/database/transaction.ts";
import { hashPassword } from "../src/modules/auth/auth-password.ts";
import { reconcileEventBookings } from "../src/modules/event-reservations/event-reservation-expiry.service.ts";
import { requestBookingCode } from "../src/modules/event-reservations/event-booking-verification.service.ts";
import { bookingCode } from "../src/modules/event-reservations/utils/booking-identity.ts";
import { dueEventIds } from "../src/modules/event-reservations/event-reservations.repository.ts";
import { findEventSeatUsage, lockProgramContext } from "../src/modules/programs/programs.public.ts";
import { serve } from "./support/http-fixture.ts";
import { isolatedTestDatabaseUrl } from "./support/test-database.ts";

const target = isolatedTestDatabaseUrl(process.env.EVENT_BOOKING_TEST_DATABASE_URL, "EVENT_BOOKING_TEST_DATABASE_URL", "cafeinn_bl052_");
process.env.DATABASE_URL = target;
process.env.EVENT_BOOKING_SECRET = "booking-integration-test-only-key";

type HttpResult = { status: number; body: {
  error: { code: string; maxGuestCount?: number };
  challenge: string;
  accessToken: string;
  expiresAt: string;
  booking: { bookingCode: string; bookingId: number; status: string; heldGuestCount: number; canCancel: boolean; cancellationReason: string | null };
  deliveryStatus: string;
  currentTerms: { surchargePerPerson: number; termsToken: string };
  items: { bookingCode: string; bookingId: number; deliveryStatus: string | null }[];
  pagination: { totalItems: number };
  heldGuestCount: number;
  status: string;
  attendanceId: number;
  surchargeId: number;
  replayed: boolean;
  held: number;
  remaining: number;
  arrived: number;
} };

async function waitForAreaLock(blocker: Connection, areaId: number, workers: Promise<{ status: number }>[]) {
  const controller = new AbortController();
  const observed = (async () => {
    while (!controller.signal.aborted) {
      const [row] = await blocker.query<{ waiting: bigint }[]>( // NOSONAR -- observe the database before polling again.
        `SELECT COUNT(DISTINCT locks.THREAD_ID) AS waiting
         FROM performance_schema.data_lock_waits AS waits
         JOIN performance_schema.data_locks AS locks
           ON locks.ENGINE = waits.ENGINE AND locks.ENGINE_LOCK_ID = waits.REQUESTING_ENGINE_LOCK_ID
         WHERE locks.OBJECT_SCHEMA = DATABASE() AND locks.OBJECT_NAME = 'service_areas'
           AND locks.INDEX_NAME = 'PRIMARY' AND locks.LOCK_TYPE = 'RECORD'
           AND locks.LOCK_STATUS = 'WAITING' AND locks.LOCK_DATA = ?`,
        [String(areaId)],
      );
      if (Number(row?.waiting) >= workers.length) return;
      await delay(25, undefined, { signal: controller.signal }); // NOSONAR -- bound the polling frequency.
    }
  })();
  try {
    await Promise.race([
      observed,
      Promise.race(workers).then(({ status }) => { throw new Error("Request returned " + status + " before MySQL reported the area lock wait."); }),
      delay(5000, undefined, { signal: controller.signal, ref: false }).then(() => {
        throw new Error("MySQL did not report the expected area lock waits.");
      }),
    ]);
  } finally {
    controller.abort();
    await Promise.allSettled([observed]);
  }
}

async function raceAtAreaLock<T extends { status: number }>(areaId: number, operations: [() => Promise<T>, () => Promise<T>]) {
  const blocker = await mariadb.createConnection(createDatabaseOptions(target));
  const workers: Promise<T>[] = [];
  try {
    await blocker.beginTransaction();
    await blocker.query("SELECT id FROM service_areas WHERE id = ? FOR UPDATE", [areaId]);
    workers.push(operations[0]());
    await waitForAreaLock(blocker, areaId, workers);
    workers.push(operations[1]());
    await waitForAreaLock(blocker, areaId, workers);
    await blocker.commit();
    return await Promise.all(workers);
  } finally {
    try {
      await blocker.end();
    } finally {
      await Promise.allSettled(workers);
    }
  }
}

test("BL-052 reservations use the published program and enforce the shared capacity and lifecycle on MySQL", async (context) => {
  const db = getPrisma();
  context.after(disconnectDatabase);
  assert.equal(await db.program.count(), 0, "Use an empty isolated schema.");
  assert.equal(await db.employee.count(), 0);
  const area = await db.serviceArea.create({ data: { name: "Booking venue", kind: "ACOUSTIC", status: "ACTIVE" } });
  const permission = await db.permission.create({ data: { code: "events.manage" } });
  const eventRole = await db.role.create({ data: {
    name: "EVENT_STAFF", rolePermissions: { create: { permissionId: permission.id } },
  } });
  const salesRole = await db.role.create({ data: { name: "SALES_STAFF" } });
  const password = "test-Reservation-052";
  const passwordHash = await hashPassword(password);
  const operators = await Promise.all([eventRole, salesRole, eventRole].map((role, index) => db.employee.create({
    data: { username: role.name + index, fullName: role.name, email: role.name + index + "@example.test", passwordHash, status: "ACTIVE",
      employeeRoles: { create: { roleId: role.id } } },
  })));

  const emails: { to: string; subject: string; text: string }[] = [];
  let failConfirmation = false;
  let confirmationOverride: (() => Promise<void>) | undefined;
  const base = await serve(createApp({
    trustedProxyIp: "127.0.0.1",
    bookingMailer: async (mail) => {
      if (failConfirmation && mail.subject.includes("SK-"))
        throw Object.assign(new Error("Test SMTP refusal"), { code: "ECONNREFUSED" });
      if (mail.subject.includes("SK-")) await confirmationOverride?.();
      emails.push(mail);
    },
  }), context);
  const publicRoot = "/api/v1/public/event-bookings";
  const publicProgram = (id: number) => "/api/v1/public/programs/" + id;
  const staffBookings = (id: number) => "/api/v1/programs/" + id + "/bookings";
  let proxyAddress = 1;
  const senderAddresses = new Map<string, string>();
  const staffSessions = new Map<string, string>();

  async function post(path: string, input: unknown, headers: Record<string, string> = {}): Promise<HttpResult> {
    const sessionId = staffSessions.get(headers.cookie);
    // Bind staff reservation fixtures to the session that issued their cookie.
    const body = sessionId && /^\/api\/v1\/programs\/\d+\/bookings(?:\/|$)/.test(path) && input && typeof input === "object"
      ? { expectedSessionId: sessionId, ...input }
      : input;
    const response = await fetch(base + path, {
      method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  }
  function requestOtp(input: { action: "CREATE"; programId: number; booking: { email: string } } | { action: "MANAGE"; email: string }) {
    const email = input.action === "CREATE" ? input.booking.email : input.email;
    let address = senderAddresses.get(email);
    if (!address) {
      address = "198.51.100." + proxyAddress++;
      senderAddresses.set(email, address);
    }
    return post(publicRoot + "/verification/request", input, { "x-forwarded-for": address });
  }
  async function login(identifier: string) {
    const response = await fetch(base + "/api/v1/auth/login", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ identifier, password }),
    });
    assert.equal(response.status, 200);
    const cookie = response.headers.get("set-cookie")!.split(";")[0];
    const { sessionId } = await response.json();
    assert.match(sessionId, /^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i);
    staffSessions.set(cookie, sessionId);
    return { cookie };
  }
  const [staff, sales, secondStaff] = await Promise.all(operators.map((operator) => login(operator.username)));
  const startsAt = new Date(Date.now() + 24 * 3_600_000);
  const endsAt = new Date(startsAt.getTime() + 3_600_000);
  const fixture = async (name: string, capacityLimit = 8, cutoff = startsAt, status: "PUBLISHED" | "DRAFT" = "PUBLISHED") => {
    const row = await db.program.create({ data: {
      name, areaId: area.id, kind: "SPECIAL", status, startsAt, endsAt,
      specialEvent: { create: { capacityLimit, surchargePerPerson: 40_000, holdMinutes: 30,
        registrationDeadline: startsAt, cancellationDeadline: cutoff } },
    } });
    if (status === "PUBLISHED") {
      const version = await db.scheduleVersion.create({ data: { programId: row.id, version: 1, status: "PUBLISHED" } });
      await db.program.update({ where: { id: row.id }, data: { publishedScheduleVersionId: version.id } });
    }
    return row;
  };

  async function terms(id: number) {
    const response = await fetch(base + publicProgram(id) + "/booking-terms");
    assert.equal(response.status, 200);
    return response.json();
  }
  async function intent(id: number, extra: Record<string, unknown> = {}) {
    return { contactName: "Guest Representative", phone: "090 123 4567", guestCount: 1, termsToken: (await terms(id)).termsToken, ...extra };
  }
  async function codeFor(input: { action: "CREATE"; programId: number; booking: { email: string } } | { action: "MANAGE"; email: string }) {
    const address = input.action === "CREATE" ? input.booking.email : input.email;
    const response = await requestOtp(input);
    assert.equal(response.status, 202, JSON.stringify(response.body));
    const mail = emails.findLast(({ to, subject }) => to === address.toLowerCase() && subject.includes("xác thực"));
    assert.ok(mail);
    assert.doesNotMatch(JSON.stringify(response.body), /"code":/);
    const code = /\b\d{6}\b/.exec(mail.text)?.[0];
    assert.ok(code);
    return { challenge: response.body.challenge, code };
  }
  async function getGuestAccess(email: string) {
    const proof = await codeFor({ action: "MANAGE", email });
    const response = await post(publicRoot + "/verification/confirm", { email, ...proof });
    assert.equal(response.status, 200, JSON.stringify(response.body));
    return { authorization: "Bearer " + response.body.accessToken };
  }
  function error(result: HttpResult, status: number, code: string) {
    assert.equal(result.status, status, JSON.stringify(result.body));
    assert.equal(result.body.error.code, code);
  }
  async function addBooking(programId: number, data: { guests: number; arrived?: number; holdUntil?: Date; email?: string; phone?: string }) {
    const row = await db.eventBooking.create({ data: {
      specialEventId: programId, guestCount: data.guests, holdUntil: data.holdUntil ?? endsAt,
      channel: "STAFF_ASSISTED", status: data.arrived ? "PARTIALLY_ARRIVED" : "HELD", contactName: "Fixture Guest",
      email: data.email, phone: data.phone,
    } });
    if (data.arrived) await db.eventAttendance.create({ data: {
      specialEventId: programId, eventBookingId: row.id, eventCheckIns: { create: { guestCount: data.arrived } },
    } });
    return row;
  }

  const admissionPath = (id: number, flow: string) => `/api/v1/programs/${id}/admissions/${flow}`;
  const admissionInput = { guestCount: 1, guestConfirmed: true, expectedSurchargePerPerson: 40_000 };
  async function liveEvent(name: string, capacity: number) {
    const event = await fixture(name, capacity);
    const now = Date.now();
    return db.program.update({ where: { id: event.id }, data: {
      startsAt: new Date(now - 60_000), endsAt: new Date(now + 3_600_000),
    } });
  }

  await context.test("BL-053 append a new direct batch to the existing attendance", async () => {
    const event = await liveEvent("A direct group arrives in stages", 4);
    const first = await post(admissionPath(event.id, "walk-ins"), {
      ...admissionInput, guestCount: 2, source: "ALREADY_SEATED", contactName: "Direct group",
      phone: "0981000000", operationId: randomUUID(),
    }, staff);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const path = admissionPath(event.id, first.body.attendanceId + "/batches");
    const input = { ...admissionInput, source: "ALREADY_SEATED", expectedArrivedGuestCount: 2, operationId: randomUUID() };
    const otherEvent = await liveEvent("Separate direct group", 4);
    error(await post(admissionPath(otherEvent.id, first.body.attendanceId + "/batches"), input, staff), 404, "EVENT_ATTENDANCE_NOT_FOUND");
    error(await post(path, input, sales), 403, "FORBIDDEN");
    const operations = [input, { ...input, operationId: randomUUID() }];
    const results = await raceAtAreaLock(area.id, [
      () => post(path, operations[0], staff),
      () => post(path, operations[1], secondStaff),
    ]);
    const [appended, stale] = results;
    error(stale, 409, "EVENT_ATTENDANCE_ARRIVALS_CHANGED");
    assert.equal(appended.status, 201, JSON.stringify(appended.body));
    assert.equal(appended.body.attendanceId, first.body.attendanceId);
    assert.deepEqual([appended.body.arrived, appended.body.held, appended.body.remaining], [3, 0, 1]);
    assert.deepEqual(await post(path, input, staff), { status: 200, body: { ...appended.body, replayed: true } });
    const tooMany = await post(path, { ...input, expectedArrivedGuestCount: 3, guestCount: 2, operationId: randomUUID() }, staff);
    error(tooMany, 409, "EVENT_CAPACITY_EXCEEDED");
    assert.equal(tooMany.body.error.maxGuestCount, 1);
    error(await post(path, { ...input, guestCount: 2 }, staff), 409, "ADMISSION_OPERATION_CONFLICT");
    assert.equal(await db.eventAttendance.count({ where: { specialEventId: event.id } }), 1);
    const charges = await db.eventSurcharge.findMany({ where: { checkIn: { attendanceId: first.body.attendanceId } }, orderBy: { id: "asc" } });
    assert.deepEqual(charges.map(({ amount }) => amount), [80_000, 40_000]);

    await db.eventAttendance.update({ where: { id: first.body.attendanceId }, data: { phone: "+84 981 000 000" } });
    const matches = await fetch(base + admissionPath(event.id, "?search=0981000000&pageSize=1"), { headers: staff });
    const { items, pagination } = await matches.json();
    assert.deepEqual(items.map(({ attendanceId }: { attendanceId: number }) => attendanceId), [first.body.attendanceId]);
    assert.deepEqual(pagination, { page: 1, pageSize: 1, totalItems: 1, totalPages: 1 });
    const outOfRange = await fetch(base + admissionPath(event.id, "?search=0981000000&pageSize=1&page=2"), { headers: staff });
    assert.deepEqual(await outOfRange.json(), { items: [], pagination: { ...pagination, page: 2 } });

    const shift = await db.cashierShift.create({ data: { employeeId: operators[0].id, openedAt: new Date() } });
    const [firstCharge, secondCharge] = charges;
    async function collection(eventSurchargeId: number, amount: number, status: "SUCCEEDED" | "PENDING") {
      return db.paymentTransaction.create({ data: {
        receivedInShiftId: shift.id, kind: "COLLECTION", method: "BANK_TRANSFER", status, amount,
        paymentAllocations: { create: { eventSurchargeId, amount } },
      }, include: { paymentAllocations: true } });
    }
    const collected = await collection(firstCharge.id, 30_000, "SUCCEEDED");
    await collection(firstCharge.id, 50_000, "PENDING");
    await collection(secondCharge.id, 40_000, "SUCCEEDED");
    const refund = await db.paymentTransaction.create({ data: {
      receivedInShiftId: shift.id, kind: "REFUND", method: "BANK_TRANSFER", status: "SUCCEEDED", amount: 5_000,
      paymentAllocations: { create: { eventSurchargeId: firstCharge.id, amount: 5_000 } },
    } });
    await db.refundRequest.create({ data: {
      allocationId: collected.paymentAllocations[0].id, status: "COMPLETED", amount: 5_000,
      reason: "Partial refund", refundTransactionId: refund.id,
    } });
    const detail = await fetch(base + admissionPath(event.id, String(first.body.attendanceId)), { headers: staff });
    assert.equal(detail.status, 200);
    const { checkIns } = await detail.json();
    assert.deepEqual(checkIns.map(({ surcharge }: { surcharge: { collectedAmount: number; remainingAmount: number } }) =>
      [surcharge.collectedAmount, surcharge.remainingAmount]), [[30_000, 50_000], [40_000, 0]]);
  });

  await context.test("BL-053 verifies booking contact and records the actual representative", async () => {
    const event = await liveEvent("Check-in by proxy", 4);
    const booking = await addBooking(event.id, { guests: 2, phone: "+84 901 234 567", email: "booker@example.test" });
    const path = admissionPath(event.id, "bookings");
    const input = { ...admissionInput, bookingCode: bookingCode(booking.id), expectedArrivedGuestCount: 0, operationId: randomUUID() };
    error(await post(path, input, staff), 400, "INVALID_INPUT");
    error(await post(path, { ...input, bookingContact: { type: "PHONE", value: "0912345678" } }, staff), 422, "BOOKING_CONTACT_MISMATCH");
    assert.equal(await db.eventAttendance.count({ where: { specialEventId: event.id } }), 0);
    const verified = { ...input, bookingContact: { type: "PHONE", value: "0901234567" }, representativeName: "Actual representative" };
    const first = await post(path, verified, staff);
    assert.equal(first.status, 201, JSON.stringify(first.body));
    const same = { ...verified, bookingContact: { type: "PHONE", value: "+84901234567" } };
    assert.deepEqual(await post(path, same, staff), { status: 200, body: { ...first.body, replayed: true } });
    error(await post(path, { ...verified, representativeName: "Another representative" }, staff), 409, "ADMISSION_OPERATION_CONFLICT");
    const second = await post(path, {
      ...input, operationId: randomUUID(), expectedArrivedGuestCount: 1,
      bookingContact: { type: "EMAIL", value: " BOOKER@example.test " },
    }, staff);
    assert.equal(second.status, 201, JSON.stringify(second.body));
    const detail = await fetch(base + admissionPath(event.id, String(first.body.attendanceId)), { headers: staff });
    assert.equal(detail.status, 200);
    const record = await detail.json();
    assert.equal(record.contactName, booking.contactName);
    const lookup = await fetch(base + admissionPath(event.id, "?search=0901234567"), { headers: staff });
    const page = await lookup.json();
    assert.equal(page.pagination.totalItems, 1);
    assert.equal(page.items[0].attendanceId, first.body.attendanceId);
    error(await post(admissionPath(event.id, first.body.attendanceId + "/batches"), {
      ...admissionInput, expectedArrivedGuestCount: 2, operationId: randomUUID(), source: "WALK_IN",
    }, staff), 409, "EVENT_ATTENDANCE_BOOKING_LINKED");
    assert.deepEqual(record.checkIns.map(({ metadata }: { metadata: { representativeName: string | null } }) => metadata.representativeName), [
      "Actual representative", null,
    ]);
  });

  await context.test("BL-053 reservation batches, replays and direct arrivals share capacity without duplicate charges", async () => {
    const event = await liveEvent("Batch check-in", 4);
    const booking = await addBooking(event.id, { guests: 3, phone: "0901234567" });
    const first = {
      ...admissionInput, operationId: randomUUID(), expectedArrivedGuestCount: 0,
      bookingCode: bookingCode(booking.id), bookingContact: { type: "PHONE", value: "0901234567" },
    };
    const direct = {
      ...admissionInput, operationId: randomUUID(), source: "ALREADY_SEATED", phone: "+84 901234567", contactName: "Another guest",
    };
    const bookedPath = admissionPath(event.id, "bookings");
    const walkInPath = admissionPath(event.id, "walk-ins");

    error(await post(bookedPath, first, sales), 403, "FORBIDDEN");
    error(await post(walkInPath, direct, staff), 409, "DIRECT_ADMISSION_ACTIVE_BOOKING");
    error(await post(bookedPath, { ...first, guestCount: 4 }, staff), 409, "BOOKING_HOLD_EXCEEDED");
    const admitted = await post(bookedPath, first, staff);
    assert.equal(admitted.status, 201, JSON.stringify(admitted.body));
    assert.deepEqual([admitted.body.arrived, admitted.body.held, admitted.body.remaining], [1, 2, 1]);
    error(await post(bookedPath, { ...first, operationId: randomUUID() }, secondStaff), 409, "BOOKING_ARRIVALS_CHANGED");
    const second = await post(bookedPath, {
      ...first, operationId: randomUUID(), guestCount: 2, expectedArrivedGuestCount: 1,
    }, secondStaff);
    assert.equal(second.status, 201, JSON.stringify(second.body));
    assert.equal(second.body.attendanceId, admitted.body.attendanceId);
    assert.deepEqual([second.body.arrived, second.body.held, second.body.remaining], [3, 0, 1]);
    assert.equal((await db.eventBooking.findUniqueOrThrow({ where: { id: booking.id } })).status, "ARRIVED");
    assert.deepEqual(await post(bookedPath, first, staff), { status: 200, body: { ...admitted.body, replayed: true } });
    error(await post(bookedPath, { ...first, guestCount: 2 }, staff), 409, "ADMISSION_OPERATION_CONFLICT");
    error(await post(walkInPath, direct, staff), 409, "DIRECT_ADMISSION_CONFIRM_NEW_GUESTS");
    const walkIn = await post(walkInPath, { ...direct, newGuestsConfirmed: true }, staff);
    assert.equal(walkIn.status, 201, JSON.stringify(walkIn.body));
    assert.notEqual(walkIn.body.attendanceId, admitted.body.attendanceId);
    assert.equal(walkIn.body.remaining, 0);
    const charges = await db.eventSurcharge.findMany({
      where: { checkIn: { attendance: { specialEventId: event.id } } }, orderBy: { id: "asc" },
    });
    assert.deepEqual(charges.map(({ amount, orderId }) => [amount, orderId]), [
      [40_000, null], [80_000, null], [40_000, null],
    ]);
    const record = await fetch(base + admissionPath(event.id, String(admitted.body.attendanceId)), { headers: staff });
    assert.equal(record.status, 200);
    const detail = await record.json();
    assert.deepEqual(detail.checkIns.map(({ guestCount }: { guestCount: number }) => guestCount), [1, 2]);
    assert.equal(detail.checkIns[0].metadata.source, "BOOKING");
  });

  await context.test("BL-053 last-place admission serializes concurrent writers and records a free surcharge", async () => {
    const event = await liveEvent("One place at a free event", 1);
    const path = admissionPath(event.id, "walk-ins");
    await db.specialEvent.update({ where: { programId: event.id }, data: { surchargePerPerson: 0 } });
    const input = {
      ...admissionInput, operationId: randomUUID(), source: "WALK_IN", phone: "0910000001", contactName: "Free guest",
    };
    error(await post(path, input, staff), 409, "EVENT_SURCHARGE_CHANGED");
    const confirmed = { ...input, expectedSurchargePerPerson: 0 };
    error(await post(path, { ...confirmed, guestConfirmed: false }, staff), 422, "SURCHARGE_NOT_ACCEPTED");
    const results = await raceAtAreaLock(area.id, [
      () => post(path, confirmed, staff),
      () => post(path, { ...confirmed, operationId: randomUUID(), phone: "0910000002" }, secondStaff),
    ]);
    const accepted = results.find(({ status }) => status === 201);
    const rejected = results.find(({ status }) => status === 409);
    assert.ok(accepted);
    assert.ok(rejected);
    error(rejected, 409, "EVENT_CAPACITY_EXCEEDED");
    const charges = await db.eventSurcharge.findMany({ where: { checkIn: { attendance: { specialEventId: event.id } } } });
    assert.deepEqual(charges.map(({ amount, orderId }) => [amount, orderId]), [[0, null]]);
    assert.equal(await db.eventAttendance.count({ where: { specialEventId: event.id } }), 1);
  });

  await context.test("BL-053 preserves previous arrivals after expiry and pauses both flows during disruption", async () => {
    const event = await liveEvent("Expired partial group with an updating schedule", 3);
    const phone = "0901234567";
    const booking = await addBooking(event.id, {
      guests: 3, arrived: 1, phone, holdUntil: new Date(Date.now() - 60_000),
    });
    const bookedPath = admissionPath(event.id, "bookings");
    const directPath = admissionPath(event.id, "walk-ins");
    const batch = {
      ...admissionInput, operationId: randomUUID(), expectedArrivedGuestCount: 1,
      bookingCode: bookingCode(booking.id), bookingContact: { type: "PHONE", value: phone },
    };
    const direct = {
      ...admissionInput, operationId: randomUUID(), source: "WALK_IN", phone, contactName: "Late guest", newGuestsConfirmed: true,
    };
    await db.program.update({ where: { id: event.id }, data: { scheduleDisruptedAt: new Date() } });
    error(await post(bookedPath, batch, staff), 409, "EVENT_ADMISSION_UPDATING");
    error(await post(directPath, direct, staff), 409, "EVENT_ADMISSION_UPDATING");
    await db.program.update({ where: { id: event.id }, data: { scheduleDisruptedAt: null } });
    error(await post(bookedPath, batch, staff), 409, "BOOKING_HOLD_UNAVAILABLE");
    error(await post(directPath, { ...direct, newGuestsConfirmed: false }, staff), 409, "DIRECT_ADMISSION_CONFIRM_NEW_GUESTS");
    assert.equal(await db.eventCheckIn.count({ where: { attendance: { specialEventId: event.id } } }), 1);
    const admitted = await post(directPath, direct, staff);
    assert.equal(admitted.status, 201, JSON.stringify(admitted.body));
    assert.deepEqual([admitted.body.arrived, admitted.body.held, admitted.body.remaining], [2, 0, 1]);
    assert.equal(await db.eventCheckIn.count({ where: { attendance: { eventBookingId: booking.id } } }), 1);
  });

  await context.test("email OTP scope, single use, SMTP refusal and verified resend", async () => {
    const event = await fixture("Online OTP");
    const draft = await fixture("Hidden Draft", 8, startsAt, "DRAFT");
    const hidden = await fetch(base + publicProgram(draft.id) + "/booking-terms");
    const missing = await fetch(base + publicProgram(2147483647) + "/booking-terms");
    assert.equal(hidden.status, 404);
    assert.equal(missing.status, hidden.status);
    assert.deepEqual(await missing.json(), await hidden.json());
    const email = "guest-online@example.test";
    const booking = { ...await intent(event.id), email };
    const verification = await codeFor({ action: "CREATE", programId: event.id, booking });
    const createPath = publicProgram(event.id) + "/bookings";
    const hiddenCreation = await post(publicProgram(draft.id) + "/bookings", { ...booking, ...verification });
    error(hiddenCreation, 404, "EVENT_BOOKING_EVENT_NOT_FOUND");
    assert.deepEqual(await post(publicProgram(2147483647) + "/bookings", { ...booking, ...verification }), hiddenCreation);
    assert.equal(await db.eventBooking.count({ where: { specialEventId: event.id } }), 0);
    error(await post(publicRoot + "/verification/confirm", { email, ...verification }), 400, "INVALID_BOOKING_CODE");
    error(await post(createPath, { ...booking, guestCount: 2, ...verification }), 400, "INVALID_BOOKING_CODE");
    assert.equal((await db.verificationCode.findFirstOrThrow({ where: { recipientEmail: email } })).failedAttempts, 2);
    failConfirmation = true;
    let created: HttpResult;
    try {
      created = await post(createPath, { ...booking, ...verification });
    } finally {
      failConfirmation = false;
    }
    assert.equal(created.status, 201, JSON.stringify(created.body));
    assert.equal(created.body.deliveryStatus, "FAILED");
    assert.equal(created.body.booking.heldGuestCount, 1);
    const { id: bookingRowId, phone: storedPhone } = await db.eventBooking.findFirstOrThrow({ where: { specialEventId: event.id } });
    assert.equal(storedPhone, "84901234567");
    const code = created.body.booking.bookingCode;
    error(await post(createPath, { ...booking, ...verification }), 400, "INVALID_BOOKING_CODE");
    error(await requestOtp({ action: "MANAGE", email }), 429, "RATE_LIMITED");
    assert.ok(created.body.accessToken);
    assert.ok(Date.parse(created.body.expiresAt) > Date.now());
    const access = { authorization: "Bearer " + created.body.accessToken };
    const stranger = await getGuestAccess("stranger@example.test");
    error(await post(publicRoot + "/cancel", { bookingCode: code }, stranger), 404, "EVENT_BOOKING_NOT_FOUND");
    assert.deepEqual((await post(publicRoot + "/lookup", {}, stranger)).body.items, []);
    const lookup = await post(publicRoot + "/lookup", {}, access);
    assert.equal(lookup.body.pagination.totalItems, 1);
    assert.equal(lookup.body.items[0].bookingCode, code);
    assert.equal(lookup.body.items[0].deliveryStatus, "FAILED");
    const staffLookup = () => post(staffBookings(event.id) + "/lookup", { search: { by: "CODE", value: code } }, staff);
    assert.equal((await staffLookup()).body.items[0].deliveryStatus, "FAILED");
    const resent = await post(publicRoot + "/resend", { bookingCode: code }, access);
    assert.deepEqual(resent, { status: 200, body: { deliveryStatus: "SENT" } });
    assert.equal((await post(publicRoot + "/lookup", {}, access)).body.items[0].deliveryStatus, "SENT");
    assert.equal((await staffLookup()).body.items[0].deliveryStatus, "SENT");
    assert.equal(await db.eventBooking.count({ where: { specialEventId: event.id } }), 1);
    const cancelled = await post(publicRoot + "/cancel", { bookingCode: code }, access);
    assert.equal(cancelled.body.status, "CANCELLED");
    assert.equal(cancelled.body.heldGuestCount, 0);
    assert.deepEqual((await post(publicRoot + "/cancel", { bookingCode: code }, access)).body, cancelled.body);
    const records = await db.auditLog.findMany({ where: { entityType: "EventBooking" }, orderBy: { id: "asc" } });
    assert.deepEqual(records.map((row) => row.action), ["BOOKING_CREATED", "BOOKING_CANCELLED"]);
    const auditDetails = JSON.stringify(records.map((row) => row.details));
    assert.doesNotMatch(auditDetails, /guest-online/);
    assert.equal(auditDetails.includes(booking.phone), false, "Audit includes the submitted phone");
    assert.equal(auditDetails.includes(storedPhone), false, "Audit includes the normalized phone");
    const deliveryRecords = await db.auditLog.findMany({ where: { entityType: "EventBookingDelivery" }, orderBy: { id: "asc" } });
    assert.deepEqual(deliveryRecords.map((row) => row.entityKey), [{ bookingId: bookingRowId }, { bookingId: bookingRowId }]);
    assert.doesNotMatch(JSON.stringify(deliveryRecords.map((row) => row.details)), /guest-online|Acoustic|0901234567|84901234567/);
  });

  await context.test("looks up missing and uncertain results and orders concurrent sends by start time", async () => {
    const event = await fixture("Confirmation delivery lookup");
    const path = staffBookings(event.id);
    const lookup = async (code: string) => {
      const response = await post(path + "/lookup", { search: { by: "CODE", value: code } }, staff);
      assert.equal(response.status, 200);
      return response.body.items[0].deliveryStatus;
    };
    const legacy = await addBooking(event.id, { guests: 1, email: "legacy-delivery@example.test" });
    assert.equal(await lookup(bookingCode(legacy.id)), null);
    const withoutEmail = await post(path, await intent(event.id, { guestConfirmed: true }), staff);
    assert.equal(withoutEmail.status, 201);
    assert.equal(withoutEmail.body.deliveryStatus, "NO_EMAIL");
    assert.equal(await lookup(withoutEmail.body.booking.bookingCode), "NO_EMAIL");

    const reference = { bookingCode: bookingCode(legacy.id) };
    confirmationOverride = async () => { throw new Error("Test incomplete SMTP reply"); };
    try {
      const result = await post(path + "/resend", reference, staff);
      assert.equal(result.status, 200);
      assert.equal(result.body.deliveryStatus, "UNCERTAIN");
      assert.equal(await lookup(reference.bookingCode), "UNCERTAIN");
    } finally {
      confirmationOverride = undefined;
    }

    let signalFirstAtMailer!: () => void;
    const firstAtMailer = new Promise<void>((resolve) => { signalFirstAtMailer = resolve; });
    let releaseFirst!: () => void;
    const firstReleased = new Promise<void>((resolve) => { releaseFirst = resolve; });
    confirmationOverride = async () => {
      confirmationOverride = undefined;
      signalFirstAtMailer();
      await firstReleased;
      throw Object.assign(new Error("Test delayed SMTP refusal"), { code: "ECONNREFUSED" });
    };
    const first = post(path + "/resend", reference, staff);
    try {
      await Promise.race([
        firstAtMailer,
        first.then(({ status }) => { throw new Error("First resend returned before SMTP: " + status); }),
        delay(5000, undefined, { ref: false }).then(() => { throw new Error("First resend did not reach SMTP"); }),
      ]);
      await delay(5); // Ensure the next SMTP attempt has a distinct millisecond timestamp.
      const second = await post(path + "/resend", reference, secondStaff);
      assert.equal(second.status, 200);
      assert.equal(second.body.deliveryStatus, "SENT");
    } finally {
      releaseFirst();
      await Promise.allSettled([first]);
      confirmationOverride = undefined;
    }
    const completedFirst = await first;
    assert.equal(completedFirst.status, 200);
    assert.equal(completedFirst.body.deliveryStatus, "FAILED");
    assert.equal(await lookup(reference.bookingCode), "SENT");
  });

  await context.test("a confirmation audit failure preserves the staff receipt and booking", async () => {
    const event = await fixture("Confirmation audit failure");
    const path = staffBookings(event.id);
    const email = "audit-delivery@example.test";
    const connection = await mariadb.createConnection(createDatabaseOptions(target));
    try {
      await connection.query("CREATE TRIGGER bl052_delivery_fail BEFORE INSERT ON audit_logs FOR EACH ROW BEGIN IF NEW.entity_type = 'EventBookingDelivery' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'BL052 test delivery audit'; END IF; END");
      const response = await post(path, await intent(event.id, { email, guestConfirmed: true }), staff);
      assert.equal(response.status, 201);
      assert.equal(response.body.deliveryStatus, "SENT");
      const code = response.body.booking.bookingCode;
      assert.ok(emails.some((mail) => mail.to === email && mail.subject.includes(code)));
      const lookup = await post(path + "/lookup", { search: { by: "CODE", value: code } }, staff);
      assert.equal(lookup.status, 200);
      assert.equal(lookup.body.items[0].deliveryStatus, null);
      assert.equal(await db.eventBooking.count({ where: { specialEventId: event.id, status: "HELD" } }), 1);
    } finally {
      try {
        await connection.query("DROP TRIGGER IF EXISTS bl052_delivery_fail");
      } finally {
        await connection.end();
      }
    }
  });

  await context.test("the online receipt uses the clock after confirmation delivery", async (testContext) => {
    const beforeCutoff = Date.now();
    const cutoff = beforeCutoff + 1000;
    testContext.mock.timers.enable({ apis: ["Date"], now: beforeCutoff });
    const event = await fixture("Confirmation crosses cancellation cutoff", 8, new Date(cutoff));
    const booking = { ...await intent(event.id), email: "confirmation-cutoff@example.test" };
    const proof = await codeFor({ action: "CREATE", programId: event.id, booking });
    confirmationOverride = async () => { testContext.mock.timers.setTime(cutoff); };
    try {
      const created = await post(publicProgram(event.id) + "/bookings", { ...booking, ...proof });
      assert.equal(created.status, 201, JSON.stringify(created.body));
      assert.equal(created.body.deliveryStatus, "SENT");
      assert.equal(created.body.booking.canCancel, false);
      assert.equal(created.body.booking.cancellationReason, "BOOKING_CANCELLATION_CLOSED");
      assert.ok(created.body.accessToken);
    } finally {
      confirmationOverride = undefined;
    }
  });

  for (const channel of ["online", "staff"] as const) {
    await context.test(`the ${channel} receipt reports an expired hold when confirmation delivery crosses its deadline`, async (testContext) => { // NOSONAR -- both cases share the confirmation override and mocked clock.
      testContext.mock.timers.enable({ apis: ["Date"], now: Date.now() });
      const event = await fixture(`Confirmation crosses ${channel} hold expiry`);
      const booking = { ...await intent(event.id), email: `confirmation-${channel}-hold-expiry@example.test` };
      confirmationOverride = async () => {
        const committed = await db.eventBooking.findFirstOrThrow({ where: { specialEventId: event.id } });
        assert.equal(committed.status, "HELD");
        assert.ok(committed.holdUntil.getTime() > Date.now());
        testContext.mock.timers.setTime(committed.holdUntil.getTime() + 1);
      };
      try {
        let created: HttpResult;
        if (channel === "staff") {
          created = await post(staffBookings(event.id), { ...booking, guestConfirmed: true }, staff);
        } else {
          const proof = await codeFor({ action: "CREATE", programId: event.id, booking });
          created = await post(publicProgram(event.id) + "/bookings", { ...booking, ...proof });
        }
        assert.equal(created.status, 201, JSON.stringify(created.body));
        assert.equal(created.body.deliveryStatus, "SENT");
        assert.equal(created.body.booking.status, "HOLD_EXPIRED");
        assert.equal(created.body.booking.heldGuestCount, 0);
        assert.equal(created.body.booking.canCancel, false);
        assert.equal(created.body.booking.cancellationReason, "BOOKING_HOLD_UNAVAILABLE");
      } finally {
        confirmationOverride = undefined;
      }
    });
  }

  await context.test("the online booking credential cannot self-cancel after the cutoff", async () => {
    const event = await fixture("Guest cancellation cutoff", 8, new Date(Date.now() - 1000));
    const booking = { ...await intent(event.id), email: "past-cutoff@example.test" };
    const proof = await codeFor({ action: "CREATE", programId: event.id, booking });
    const created = await post(publicProgram(event.id) + "/bookings", { ...booking, ...proof });
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const result = await post(publicRoot + "/cancel", { bookingCode: created.body.booking.bookingCode }, {
      authorization: "Bearer " + created.body.accessToken,
    });
    error(result, 409, "BOOKING_CANCELLATION_CLOSED");
    assert.equal((await db.eventBooking.findFirstOrThrow({ where: { specialEventId: event.id } })).status, "HELD");
  });

  await context.test("OTP delivery failures log a safe challenge ID and keep the issued response", async () => {
    const email = "undeliverable-otp@example.test";
    const warnings: { fields: unknown; message: unknown }[] = [];
    const response = await requestBookingCode({ action: "MANAGE", email }, async ({ to, text }) => {
      throw Object.assign(new Error(to + " " + text), {
        code: "EENVELOPE", responseCode: 550, response: to + " " + text,
      });
    }, {
      warn: (fields: unknown, message?: unknown) => { warnings.push({ fields, message }); },
    });
    const challenge = await db.verificationCode.findFirstOrThrow({ where: { recipientEmail: email } });
    assert.equal(response.challenge.split(".")[0], String(challenge.id));
    assert.equal(response.expiresAt, challenge.expiresAt.toISOString());
    assert.deepEqual(warnings, [{
      fields: { challengeId: challenge.id, error: { code: "EENVELOPE", responseCode: 550 } },
      message: "Unable to send event booking verification email.",
    }]);
    error(await requestOtp({ action: "MANAGE", email }), 429, "RATE_LIMITED");
  });

  await context.test("OTP expiry, exhausted attempts and committed issuance cooldown", async () => {
    const expiredEmail = "expired@example.test";
    const expired = await codeFor({ action: "MANAGE", email: expiredEmail });
    await db.verificationCode.updateMany({ where: { recipientEmail: expiredEmail }, data: { expiresAt: new Date(Date.now() - 1000) } });
    error(await post(publicRoot + "/verification/confirm", { email: expiredEmail, ...expired }), 400, "INVALID_BOOKING_CODE");
    const limitedEmail = "attempts@example.test";
    const limited = await codeFor({ action: "MANAGE", email: limitedEmail });
    await db.verificationCode.updateMany({ where: { recipientEmail: limitedEmail }, data: { failedAttempts: 5 } });
    error(await post(publicRoot + "/verification/confirm", { email: limitedEmail, ...limited }), 400, "INVALID_BOOKING_CODE");
    const racedEmail = "cooldown@example.test";
    const results = await Promise.all([1, 2].map(() => requestOtp({ action: "MANAGE", email: racedEmail })));
    assert.deepEqual(results.map(({ status }) => status).sort((left, right) => left - right), [202, 429]);
    assert.equal(await db.verificationCode.count({ where: { recipientEmail: racedEmail } }), 1);
  });

  await context.test("staff create, legacy contacts, scoped lookup and cancellation after the guest deadline", async () => {
    const event = await fixture("Staff", 8, new Date(Date.now() - 1000));
    const another = await fixture("Different event");
    const legacy = await addBooking(event.id, { guests: 1, email: " Legacy@example.test ", phone: "8400901234567" });
    const path = staffBookings(event.id);
    const request = { ...await intent(event.id), guestConfirmed: true };
    error(await post(path, request, sales), 403, "FORBIDDEN");
    error(await post(path, request, staff), 409, "EVENT_BOOKING_DUPLICATE");
    error(await post(path, { ...request, email: "staff-created@example.test" }, staff), 409, "EVENT_BOOKING_DUPLICATE");
    const created = await post(path, { ...request, email: "legacy@example.test", phone: "0912345678" }, staff);
    assert.equal(created.status, 201, JSON.stringify(created.body));
    const byPhone = await post(path + "/lookup", { search: { by: "PHONE", value: "+84 (0) 90 123 4567" }, pageSize: 1 }, staff);
    assert.equal(byPhone.body.pagination.totalItems, 1);
    assert.equal(byPhone.body.items[0].bookingId, legacy.id);
    const beyond = await post(path + "/lookup", { search: { by: "PHONE", value: "0901234567" }, page: 3, pageSize: 1 }, staff);
    assert.deepEqual(beyond.body, { items: [], pagination: { page: 3, pageSize: 1, totalItems: 1, totalPages: 1 } });
    const access = await getGuestAccess("legacy@example.test");
    const code = bookingCode(legacy.id);
    error(await post(publicRoot + "/cancel", { bookingCode: code }, access), 409, "BOOKING_CANCELLATION_CLOSED");
    error(await post(staffBookings(another.id) + "/cancel", { bookingCode: code, reason: "Request" }, staff), 404, "EVENT_BOOKING_NOT_FOUND");
    const cancelled = await post(path + "/cancel", { bookingCode: code, reason: "Caller requested cancellation" }, staff);
    assert.equal(cancelled.body.status, "CANCELLED");
    const replacement = await post(path, { ...request, email: "LEGACY@example.test" }, staff);
    assert.equal(replacement.status, 201, JSON.stringify(replacement.body));
    error(await post(path, { ...request, phone: "+84 00090 123 4567" }, staff), 409, "EVENT_BOOKING_DUPLICATE");
    const audit = await db.auditLog.findFirstOrThrow({ where: { action: "BOOKING_CANCELLED", employeeId: operators[0].id } });
    assert.deepEqual(audit.entityKey, { id: legacy.id });
  });

  await context.test("staff booking requests require the authenticated session even after the same account signs in again", async () => {
    const event = await fixture("Staff session binding");
    const booking = await addBooking(event.id, { guests: 1, email: "session-binding@example.test" });
    const path = staffBookings(event.id);
    const expectedSessionId = staffSessions.get(staff.cookie);
    const session = await fetch(base + "/api/v1/auth/session", { headers: staff });
    assert.equal((await session.json()).sessionId, expectedSessionId);
    const renewed = await login(operators[0].username);
    assert.notEqual(staffSessions.get(renewed.cookie), expectedSessionId);
    const bookingCodeValue = bookingCode(booking.id);
    const emailCount = emails.length;
    const auditCount = await db.auditLog.count({ where: { entityType: { in: ["EventBooking", "EventBookingDelivery"] } } });
    const bodies = [
      ["", { ...await intent(event.id), guestConfirmed: true }],
      ["/lookup", { search: { by: "CODE", value: bookingCodeValue } }],
      ["/cancel", { bookingCode: bookingCodeValue, reason: "Customer request" }],
      ["/resend", { bookingCode: bookingCodeValue }],
    ] as const;
    const results = await Promise.all(bodies.map(([suffix, body]) =>
      post(path + suffix, { ...body, expectedSessionId }, renewed)));
    for (const result of results) {
      error(result, 409, "STAFF_SESSION_CHANGED");
      assert.equal(Object.hasOwn(result.body, "items"), false);
    }
    assert.equal(emails.length, emailCount);
    assert.equal(await db.auditLog.count({ where: { entityType: { in: ["EventBooking", "EventBookingDelivery"] } } }), auditCount);
    assert.equal(await db.eventBooking.count({ where: { specialEventId: event.id } }), 1);
    assert.equal((await db.eventBooking.findUniqueOrThrow({ where: { id: booking.id } })).status, "HELD");
  });

  await context.test("changed terms and failed audit preserve the verified booking attempt", async () => {
    const event = await fixture("Terms and rollback");
    const original = { ...await intent(event.id), email: "old-terms@example.test" };
    const proof = await codeFor({ action: "CREATE", programId: event.id, booking: original });
    await db.specialEvent.update({ where: { programId: event.id }, data: { surchargePerPerson: 50_000 } });
    const path = publicProgram(event.id) + "/bookings";
    const changed = await post(path, { ...original, ...proof });
    error(changed, 409, "EVENT_BOOKING_TERMS_CHANGED");
    assert.equal(changed.body.currentTerms.surchargePerPerson, 50_000);
    assert.notEqual(changed.body.currentTerms.termsToken, original.termsToken);
    assert.equal(await db.eventBooking.count({ where: { specialEventId: event.id } }), 0);

    const booking = { ...await intent(event.id), email: "rollback@example.test" };
    const rollbackProof = await codeFor({ action: "CREATE", programId: event.id, booking });
    const auditCount = await db.auditLog.count({ where: { action: "BOOKING_CREATED" } });
    const connection = await mariadb.createConnection(createDatabaseOptions(target));
    let transactionError: unknown;
    const originalTransaction = db.$transaction;
    db.$transaction = (async (...args: Parameters<typeof db.$transaction>) => {
      try {
        return await originalTransaction.apply(db, args);
      } catch (cause) {
        transactionError = cause;
        throw cause;
      }
    }) as typeof db.$transaction;
    try {
      await connection.query("CREATE TRIGGER bl052_rollback BEFORE INSERT ON audit_logs FOR EACH ROW BEGIN IF NEW.action = 'BOOKING_CREATED' THEN SIGNAL SQLSTATE '45000' SET MESSAGE_TEXT = 'BL052 test rollback'; END IF; END");
      const failed = await post(path, { ...booking, ...rollbackProof });
      error(failed, 500, "INTERNAL_ERROR");
      assert.doesNotMatch(JSON.stringify(failed.body), /BL052 test rollback/);
      assert.ok(transactionError instanceof Error);
      assert.match(transactionError.message, /BL052 test rollback/);
      assert.equal(await db.eventBooking.count({ where: { specialEventId: event.id } }), 0);
      assert.equal(await db.auditLog.count({ where: { action: "BOOKING_CREATED" } }), auditCount);
    } finally {
      db.$transaction = originalTransaction;
      try {
        await connection.query("DROP TRIGGER IF EXISTS bl052_rollback");
      } finally {
        await connection.end();
      }
    }
    assert.equal((await post(path, { ...booking, ...rollbackProof })).status, 201);
    assert.equal(await db.eventBooking.count({ where: { specialEventId: event.id } }), 1);
    assert.equal(await db.auditLog.count({ where: { action: "BOOKING_CREATED" } }), auditCount + 1);
  });

  await context.test("a six-person hold counts only guests who have yet to arrive", async () => {
    const held = await fixture("Six places held", 10);
    const partial = await fixture("Four places held after arrivals", 10);
    await addBooking(held.id, { guests: 6 });
    await addBooking(partial.id, { guests: 6, arrived: 2 });
    const usage = await transaction((tx) => findEventSeatUsage(tx, [held.id, partial.id], new Date()));
    assert.deepEqual(usage.get(held.id), { arrived: 0, held: 6 });
    assert.deepEqual(usage.get(partial.id), { arrived: 2, held: 4 });
    const tooLarge = { ...await intent(held.id, { guestCount: 6 }), guestConfirmed: true };
    error(await post(staffBookings(held.id), tooLarge, staff), 409, "EVENT_CAPACITY_EXCEEDED");
    const fits = { ...await intent(partial.id, { guestCount: 4 }), guestConfirmed: true };
    assert.equal((await post(staffBookings(partial.id), fits, staff)).status, 201);
  });

  await context.test("competing online and assisted writers serialize capacity and customer identity", async () => {
    async function expectConflict(event: Awaited<ReturnType<typeof fixture>>, phone: string, guestCount: number, code: string) {
      const email = "race-" + event.id + "@example.test";
      const booking = { ...await intent(event.id), email, guestCount };
      const proof = await codeFor({ action: "CREATE", programId: event.id, booking });
      const staffInput = { ...await intent(event.id, { phone, email: "staff-" + event.id + "@example.test" }), guestCount, guestConfirmed: true };
      const results = await raceAtAreaLock(area.id, [
        () => post(publicProgram(event.id) + "/bookings", { ...booking, ...proof }),
        () => post(staffBookings(event.id), staffInput, staff),
      ]);
      assert.equal(results.filter(({ status }) => status === 201).length, 1);
      const rejected = results.find((result) => result.status === 409);
      assert.ok(rejected);
      error(rejected, 409, code);
      assert.equal(await db.eventBooking.count({ where: { specialEventId: event.id } }), 1);
      assert.equal((await db.eventBooking.findFirstOrThrow({ where: { specialEventId: event.id } })).guestCount, guestCount);
    }
    await expectConflict(await fixture("Two groups of six", 10), "0912345678", 6, "EVENT_CAPACITY_EXCEEDED");
    await expectConflict(await fixture("Duplicate race", 3), "+84 90 123 4567", 1, "EVENT_BOOKING_DUPLICATE");
  });

  await context.test("partial check-ins survive locked cancellation, expiry and no-show reconciliation", async () => {
    const event = await fixture("Partial arrival");
    const holdUntil = new Date(startsAt.getTime() + 30 * 60_000);
    const partial = await addBooking(event.id, { guests: 5, arrived: 2, holdUntil });
    const absent = await addBooking(event.id, { guests: 3, holdUntil });
    const path = staffBookings(event.id);
    error(await post(path + "/cancel", { bookingCode: bookingCode(partial.id), reason: "Request" }, staff), 409, "BOOKING_ALREADY_CHECKED_IN");
    const usage = (time: Date) => transaction(async (tx) => (await findEventSeatUsage(tx, [event.id], time)).get(event.id));
    assert.deepEqual(await usage(new Date(holdUntil.getTime() - 1)), { arrived: 2, held: 6 });
    assert.deepEqual(await usage(holdUntil), { arrived: 2, held: 0 });
    const due = (time: Date) => transaction((tx) => dueEventIds(tx, time, event.id - 1));
    assert.deepEqual(await due(holdUntil), [{ programId: event.id }]);
    assert.equal(await reconcileEventBookings(event.id, () => holdUntil), 2);
    assert.equal(await reconcileEventBookings(event.id, () => holdUntil), 0);
    assert.equal(await reconcileEventBookings(event.id, () => endsAt), 1);
    assert.equal(await reconcileEventBookings(event.id, () => endsAt), 0);
    assert.deepEqual(await due(endsAt), []);
    const states = await db.eventBooking.findMany({ where: { id: { in: [partial.id, absent.id] } }, orderBy: { id: "asc" } });
    assert.deepEqual(states.map(({ status }) => status), ["HOLD_EXPIRED", "NO_SHOW"]);
    assert.deepEqual(await usage(endsAt), { arrived: 2, held: 0 });
    const audit = await db.auditLog.findMany({ where: {
      action: "BOOKING_HOLD_RELEASED", details: { path: "$.programId", equals: event.id },
    } });
    assert.equal(audit.length, 2);
  });

  await context.test("reservation creation serializes with BL-049 event cancellation", async () => {
    const event = await fixture("Cancelled during a reservation");
    const request = { ...await intent(event.id), guestConfirmed: true };
    const results = await raceAtAreaLock(area.id, [
      () => post(staffBookings(event.id), request, staff),
      () => post("/api/v1/programs/" + event.id + "/cancel", { programRevision: event.revision, reason: "Test cancellation" }, secondStaff),
    ]);
    assert.equal(results[1].status, 200, JSON.stringify(results[1].body));
    if (results[0].status !== 201) error(results[0], 409, "EVENT_REGISTRATION_CLOSED");
    const bookings = await db.eventBooking.findMany({ where: { specialEventId: event.id } });
    assert.equal(bookings.length, results[0].status === 201 ? 1 : 0);
    assert.ok(bookings.every(({ status }) => status === "CANCELLED"));
  });

  await context.test("cancellation and a check-in fixture serialize on the same lock", async () => {
    const event = await fixture("Cancellation versus first arrival");
    const booking = await addBooking(event.id, { guests: 3 });
    const [cancellation, admission] = await raceAtAreaLock<{ status: number }>(area.id, [
      () => post(staffBookings(event.id) + "/cancel", { bookingCode: bookingCode(booking.id), reason: "Request" }, staff),
      () => transaction(async (tx) => {
        await lockProgramContext(tx, event.id);
        const current = await tx.eventBooking.findUniqueOrThrow({ where: { id: booking.id } });
        if (current.status !== "HELD") return { status: 409 };
        await tx.eventAttendance.create({ data: {
          specialEventId: event.id, eventBookingId: booking.id, eventCheckIns: { create: { guestCount: 1 } },
        } });
        await tx.eventBooking.update({ where: { id: booking.id }, data: { status: "PARTIALLY_ARRIVED" } });
        return { status: 201 };
      }),
    ]);
    const current = await db.eventBooking.findUniqueOrThrow({ where: { id: booking.id }, include: { eventAttendance: true } });
    if (cancellation.status === 200) {
      assert.equal(admission.status, 409);
      assert.equal(current.status, "CANCELLED");
      assert.equal(current.eventAttendance, null);
    } else {
      assert.equal(cancellation.status, 409);
      assert.equal(admission.status, 201);
      assert.equal(current.status, "PARTIALLY_ARRIVED");
      assert.ok(current.eventAttendance);
    }
  });
});
