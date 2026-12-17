import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { MAX_UNSIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import {
  admissionBlock, applyArrival, seatAvailability,
} from "../src/modules/event-admissions/event-admissions.policy.ts";
import { surchargeAmount } from "../src/modules/event-admissions/utils/surcharge-amount.ts";
import { attendancePage } from "../src/modules/event-admissions/event-admissions.repository.ts";
import type { Transaction } from "../src/database/transaction.ts";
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

test("attendance search matches stored phone formats for both direct and booked guests", async () => {
  const search = "090 123 4567";
  const phone = { in: [search, "84901234567", "+84901234567", "0084901234567", "0901234567"] };
  const contactName = { contains: search };
  const expected = {
    specialEventId: 7,
    OR: [{ contactName }, { phone }, { eventBooking: { OR: [{ contactName }, { phone }] } }],
  };
  const tx = { eventAttendance: {
    count: async ({ where }: { where: unknown }) => {
      assert.deepEqual(where, expected);
      return 0;
    },
    findMany: async ({ where }: { where: unknown }) => {
      assert.deepEqual(where, expected);
      return [];
    },
  } } as unknown as Transaction;
  await attendancePage(tx, 7, { search, page: 1, pageSize: 10 });
});

test("admission routes validate authenticated inputs and describe replay and capacity errors in Swagger", async (context) => {
  const base = await serve(createApp(), context);
  const prefix = "/api/v1/programs/12/admissions";
  const writes = ["bookings", "walk-ins"].map((name) => ["POST", prefix + "/" + name] as const);
  await expectStaffSessionRequired(base, [...writes, ...["", "/context", "/1"].map((suffix) =>
    ["GET", prefix + suffix] as const)]);
  await expectForeignOriginRejected(base, writes);
  const mockCookie = "cafeinn_session=" + "a".repeat(64);
  const validBatch = {
    operationId: "550e8400-e29b-41d4-a716-446655440000",
    bookingCode: "SK-000123", guestCount: 1,
    expectedArrivedGuestCount: 0, guestConfirmed: true, expectedSurchargePerPerson: 25000,
  };
  await expectInvalidBodies(base, "POST", prefix + "/bookings", [
    { ...validBatch, guestCount: 0 },
    { ...validBatch, expectedArrivedGuestCount: undefined },
    { ...validBatch, amount: 12345 },
    { ...validBatch, operationId: "reused-key" },
  ], mockCookie);
  await expectInvalidQueries(base, prefix, ["page=0", "pageSize=51", "search=", "sort=phone"], mockCookie);

  const document = await (await fetch(base + "/api-docs.json")).json();
  const path = "/api/v1/programs/{programId}/admissions";
  for (const [method, suffix] of [
    ["get", ""], ["get", "/context"], ["get", "/{attendanceId}"], ["post", "/bookings"], ["post", "/walk-ins"],
  ]) {
    openApiStaffOnlyOperations(document, path + suffix, [method]);
  }
  const booking = document.paths[path + "/bookings"].post;
  assert.ok(booking.requestBody.content["application/json"].schema.required.includes("expectedArrivedGuestCount"));
  assert.ok(booking.responses["200"].content["application/json"].schema.properties.replayed);
  assert.ok(booking.responses["409"].content["application/json"].schema.properties.error.properties.maxGuestCount);
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});
