import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import type { Transaction } from "../src/database/transaction.ts";
import { MAX_UNSIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import {
  admissionBlock, applyArrival, seatAvailability,
} from "../src/modules/event-admissions/event-admissions.policy.ts";
import { surchargeAmount } from "../src/modules/event-admissions/utils/surcharge-amount.ts";
import {
  expectForeignOriginRejected, expectInvalidBodies, expectInvalidQueries, expectStaffSessionRequired,
  openApiStaffOnlyOperations,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

test("reserved arrivals transfer places from held to arrived even when no general places remain", () => {
  const full = seatAvailability(10, { arrived: 6, held: 4 });
  assert.deepEqual(applyArrival(full, 3, true), { arrived: 9, held: 1, remaining: 0 });
  const available = seatAvailability(10, { arrived: 5, held: 2 });
  assert.deepEqual(applyArrival(available, 3, false), { arrived: 8, held: 2, remaining: 0 });
});

test("special-event admission uses a half-open window and pauses on disruption or cancellation", () => {
  const startsAt = new Date("2030-01-01T12:00:00Z");
  const endsAt = new Date("2030-01-01T13:00:00Z");
  const opensAt = new Date("2030-01-01T11:45:00Z");
  const event = { status: "PUBLISHED", scheduleDisruptedAt: null, startsAt, endsAt };
  assert.equal(admissionBlock(event, new Date(opensAt.getTime() - 1)), "EVENT_ADMISSION_CLOSED");
  assert.equal(admissionBlock(event, opensAt), null);
  assert.equal(admissionBlock(event, new Date(endsAt.getTime() - 1)), null);
  assert.equal(admissionBlock(event, endsAt), "EVENT_ADMISSION_CLOSED");
  assert.equal(admissionBlock({ ...event, scheduleDisruptedAt: startsAt }, startsAt), "EVENT_ADMISSION_UPDATING");
  assert.equal(admissionBlock({ ...event, status: "CANCELLED" }, startsAt), "EVENT_ADMISSION_CLOSED");
});

test("surcharge calculation accepts free admission and rejects amounts beyond the storage limit", () => {
  assert.equal(surchargeAmount(0, 2), 0);
  assert.equal(surchargeAmount(MAX_UNSIGNED_INT, 1), MAX_UNSIGNED_INT);
  assert.throws(() => surchargeAmount(MAX_UNSIGNED_INT, 2), { code: "EVENT_SURCHARGE_OUT_OF_RANGE" });
});

function receptionSession() {
  const sessionId = crypto.randomUUID();
  const employee = { id: 2, status: "ACTIVE", fullName: "Reception", employeeRoles: [
    { role: { name: "Staff", rolePermissions: [{ permission: { code: "events.manage" } }] } },
  ] };
  const tx = {
    $queryRaw: async () => [{ id: employee.id }],
    authSession: { findUnique: async () => ({ id: sessionId, employee, expiresAt: new Date(Date.now() + 60_000), updatedAt: new Date() }), update: async () => ({}) },
  };
  return { employee, sessionId, tx };
}

function serveAdmissions(context: TestContext, tx: object) {
  const db = getPrisma("mysql://test:test@127.0.0.1:3306/unused");
  Object.defineProperty(db, "$transaction", { configurable: true,
    value: (work: (tx: Transaction) => unknown) => work(tx as unknown as Transaction) });
  context.after(disconnectDatabase);
  return serve(createApp(), context);
}

test("admissions compare the reviewed session inside the transaction before accessing event data", async (context) => {
  const { sessionId, tx } = receptionSession();
  const base = await serveAdmissions(context, tx);
  const headers = { cookie: "cafeinn_session=" + "a".repeat(64), "content-type": "application/json" };
  assert.equal((await (await fetch(base + "/api/v1/auth/session", { headers })).json()).sessionId, sessionId);
  const common = { expectedSessionId: crypto.randomUUID(), operationId: crypto.randomUUID(), guestCount: 1,
    guestConfirmed: true, expectedSurchargePerPerson: 100 };
  for (const [path, fields] of [
    ["bookings", { bookingCode: "SK-000123", bookingContact: { type: "PHONE", value: "0901234567" }, expectedArrivedGuestCount: 0 }],
    ["walk-ins", { source: "WALK_IN", contactName: "Test guest", phone: "0901234567" }],
    ["1/batches", { source: "WALK_IN", expectedArrivedGuestCount: 1 }],
  ] as const) {
    const response = await fetch(base + "/api/v1/programs/1/admissions/" + path, {
      method: "POST", headers, body: JSON.stringify({ ...common, ...fields }),
    });
    assert.equal(response.status, 409, path);
    assert.equal((await response.json()).error.code, "STAFF_SESSION_CHANGED");
  }
});

test("authorized handoff finds an exact committed receipt without exposing the original request", async (context) => {
  const { employee, tx } = receptionSession();
  const createdAt = new Date().toISOString();
  const receipt = { attendanceId: 3, checkInId: 4, surchargeId: 5, guestCount: 2, unitPrice: 10, amount: 20,
    bookingCode: null, bookingStatus: null, bookingArrivedGuestCount: null, bookingHeldGuestCount: null,
    arrived: 2, held: 0, remaining: 18, createdAt };
  const operations = [receipt, { ...receipt, checkInId: 6, surchargeId: 7, arrived: 4, remaining: 16 }].map(snapshot => ({
    employeeId: employee.id + 1, entityKey: { id: snapshot.checkInId }, details: {
      operationId: crypto.randomUUID(), receipt: snapshot, source: "WALK_IN", diningTableId: null, fingerprint: "private",
    },
  }));
  const operationId = operations[1].details.operationId;
  const eventCheckIns = [4, 6, 8].map(id => ({ id, guestCount: 2, createdAt, eventSurcharge: null }));
  const base = await serveAdmissions(context, { ...tx,
    program: { findUnique: async () => ({ kind: "SPECIAL", specialEvent: {} }) },
    eventAttendance: { findFirst: async ({ where }: { where: { id: number; specialEventId: number } }) => {
      assert.deepEqual(where, { id: 3, specialEventId: 1 });
      return { id: 3, createdAt, eventCheckIns };
    } },
    auditLog: {
      findFirst: async ({ where }: { where: { AND: { details: { equals: unknown } }[] } }) =>
        where.AND[0].details.equals === 1 && operations.find(op => op.details.operationId === where.AND[1].details.equals) || null,
      findMany: async () => operations,
    },
  });
  const headers = { cookie: "cafeinn_session=" + "a".repeat(64) };
  const prefix = base + "/api/v1/programs/1/admissions";
  const search = "?search=" + operationId.toUpperCase();
  const page = await (await fetch(prefix + search, { headers })).json();
  assert.deepEqual(page.items.map((item: { attendanceId: number }) => item.attendanceId), [3]);
  const detail = await (await fetch(prefix + "/3", { headers })).json();
  assert.deepEqual(detail.checkIns.map((batch: { operation: unknown }) => batch.operation),
    [...operations.map(({ details }) => ({ operationId: details.operationId, receipt: details.receipt })), null]);
  const otherEvent = await (await fetch(base + "/api/v1/programs/2/admissions" + search, { headers })).json();
  assert.deepEqual(otherEvent.items, []);
  employee.employeeRoles[0].role.rolePermissions[0].permission.code = "tables.manage";
  assert.equal((await fetch(prefix + search, { headers })).status, 403);
  assert.equal((await fetch(prefix + "/3", { headers })).status, 403);
});

test("admission routes validate authenticated inputs and describe replay and capacity errors in Swagger", async (context) => {
  const base = await serve(createApp(), context);
  const prefix = "/api/v1/programs/12/admissions";
  const writes = ["bookings", "walk-ins", "1/batches"].map((name) => ["POST", prefix + "/" + name] as const);
  await expectStaffSessionRequired(base, [...writes, ...["", "/context", "/tables", "/1"].map((suffix) =>
    ["GET", prefix + suffix] as const)]);
  await expectForeignOriginRejected(base, writes);
  const mockCookie = "cafeinn_session=" + "a".repeat(64);
  const validBatch = {
    expectedSessionId: crypto.randomUUID(),
    operationId: "550e8400-e29b-41d4-a716-446655440000",
    bookingCode: "SK-000123", guestCount: 1,
    bookingContact: { type: "PHONE", value: "0901234567" },
    expectedArrivedGuestCount: 0, guestConfirmed: true, expectedSurchargePerPerson: 25000,
  };
  await expectInvalidBodies(base, "POST", prefix + "/bookings", [
    { ...validBatch, expectedSessionId: undefined },
    { ...validBatch, guestCount: 0 },
    { ...validBatch, bookingContact: undefined },
    { ...validBatch, bookingContact: { type: "EMAIL", value: "invalid" } },
    { ...validBatch, expectedArrivedGuestCount: undefined },
    { ...validBatch, amount: 12345 },
    { ...validBatch, operationId: "reused-key" },
  ], mockCookie);
  const directBatch = {
    expectedSessionId: validBatch.expectedSessionId,
    operationId: validBatch.operationId, source: "WALK_IN", guestCount: 1,
    expectedArrivedGuestCount: 2, guestConfirmed: true, expectedSurchargePerPerson: 25000,
  };
  await expectInvalidBodies(base, "POST", prefix + "/1/batches", [
    { ...directBatch, expectedSessionId: undefined },
    { ...directBatch, expectedArrivedGuestCount: undefined },
    { ...directBatch, source: "BOOKING" },
    { ...directBatch, phone: "0901234567" },
  ], mockCookie);
  await expectInvalidBodies(base, "POST", prefix + "/walk-ins", [
    { ...directBatch, expectedArrivedGuestCount: undefined, expectedSessionId: undefined,
      contactName: "Example Guest", phone: "0901234567" },
  ], mockCookie);
  await expectInvalidQueries(base, prefix, ["page=0", "pageSize=51", "search=", "sort=phone"], mockCookie);
  await expectInvalidQueries(base, prefix + "/tables", ["page=0", "areaId=3"], mockCookie);

  const document = await (await fetch(base + "/api-docs.json")).json();
  const path = "/api/v1/programs/{programId}/admissions";
  for (const [method, suffix] of [
    ["get", ""], ["get", "/context"], ["get", "/tables"], ["get", "/{attendanceId}"], ["post", "/bookings"], ["post", "/walk-ins"], ["post", "/{attendanceId}/batches"],
  ]) {
    openApiStaffOnlyOperations(document, path + suffix, [method]);
    if (method === "post") {
      const endpoint = document.paths[path + suffix].post;
      assert.ok(endpoint.requestBody.content["application/json"].schema.required.includes("expectedSessionId"));
      assert.match(endpoint.responses["409"].description, /STAFF_SESSION_CHANGED/);
    }
  }
  const booking = document.paths[path + "/bookings"].post;
  const batch = document.paths[path + "/{attendanceId}"].get.responses["200"].content["application/json"].schema.properties.checkIns.items;
  assert.ok(batch.properties.operation);
  assert.match(document.paths[path].get.description, /operation ID/i);
  assert.ok(booking.requestBody.content["application/json"].schema.required.includes("expectedArrivedGuestCount"));
  assert.ok(booking.requestBody.content["application/json"].schema.required.includes("bookingContact"));
  assert.match(booking.responses["422"].description, /BOOKING_CONTACT_MISMATCH/);
  assert.ok(booking.responses["200"].content["application/json"].schema.properties.replayed);
  assert.ok(booking.responses["409"].content["application/json"].schema.properties.error.properties.maxGuestCount);
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});
