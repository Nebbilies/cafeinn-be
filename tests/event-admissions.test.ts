import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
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

test("admission routes validate authenticated inputs and describe replay and capacity errors in Swagger", async (context) => {
  const base = await serve(createApp(), context);
  const prefix = "/api/v1/programs/12/admissions";
  const writes = ["bookings", "walk-ins", "1/batches"].map((name) => ["POST", prefix + "/" + name] as const);
  await expectStaffSessionRequired(base, [...writes, ...["", "/context", "/tables", "/1"].map((suffix) =>
    ["GET", prefix + suffix] as const)]);
  await expectForeignOriginRejected(base, writes);
  const mockCookie = "cafeinn_session=" + "a".repeat(64);
  const validBatch = {
    operationId: "550e8400-e29b-41d4-a716-446655440000",
    expectedSessionId: "6b268a77-f793-4034-b99c-035dcb1ca025",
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
    operationId: validBatch.operationId, expectedSessionId: validBatch.expectedSessionId, source: "WALK_IN", guestCount: 1,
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
  }
  const booking = document.paths[path + "/bookings"].post;
  for (const suffix of ["/bookings", "/walk-ins", "/{attendanceId}/batches"]) {
    const write = document.paths[path + suffix].post;
    assert.ok(write.requestBody.content["application/json"].schema.required.includes("expectedSessionId"));
    assert.match(write.responses["409"].description, /STAFF_SESSION_CHANGED/);
  }
  assert.ok(booking.requestBody.content["application/json"].schema.required.includes("expectedArrivedGuestCount"));
  assert.ok(booking.requestBody.content["application/json"].schema.required.includes("bookingContact"));
  assert.match(booking.responses["422"].description, /BOOKING_CONTACT_MISMATCH/);
  assert.ok(booking.responses["200"].content["application/json"].schema.properties.replayed);
  assert.ok(booking.responses["409"].content["application/json"].schema.properties.error.properties.maxGuestCount);
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});
