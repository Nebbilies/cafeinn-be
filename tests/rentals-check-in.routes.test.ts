import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { MAX_SIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import { BOOKING_STAFF_ACTIONS } from "../src/modules/bookings/bookings.constants.ts";
import {
  BOOKING_CHECK_IN_BLOCKERS,
  ROOM_RENTAL_STATUSES,
} from "../src/modules/rentals/rentals.constants.ts";
import { walkInCheckIn } from "../src/modules/rentals/rentals.check-in.schema.ts";
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectInvalidIds,
  expectStaffSessionRequired,
  openApiStaffOnlyOperations,
  ROOM_RENTAL_PROPERTY_NAMES,
  sortedKeys,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const bookingsPath = "/api/v1/bookings";
const rentalsPath = "/api/v1/room-rentals";
const cookie = "cafeinn_session=" + "b".repeat(64);
const badIds = ["0", "-1", "abc", "1.5", String(MAX_SIGNED_INT + 1)];

const walkInBody = {
  roomId: 1,
  expectedCheckoutAt: "2026-12-20T11:00:00.000Z",
  contactName: "Walk-in Guest",
  phone: "0900000000",
  guestCount: 2,
};

function checkInPath(id: string | number) {
  return `${bookingsPath}/${id}/check-in`;
}

type SchemaNode = {
  enum?: (string | null)[];
  type?: string;
  nullable?: boolean;
  properties?: Record<string, SchemaNode>;
  items?: SchemaNode;
  required?: string[];
  maxLength?: number;
  minLength?: number;
};

type DocumentedOperation = {
  description?: string;
  security?: unknown;
  requestBody?: { required?: boolean; content: { "application/json"?: { schema: SchemaNode } } };
  parameters?: { name: string }[];
  responses: Record<
    string,
    { description?: string; content?: { "application/json"?: { schema: SchemaNode } } }
  >;
};

async function openApiDocument(base: string) {
  const response = await fetch(`${base}/api-docs.json`);
  assert.equal(response.status, 200);
  return (await response.json()) as {
    paths: Record<string, Record<string, DocumentedOperation>>;
  };
}

test("check-in routes require a staff session", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ["POST", checkInPath(1), { guestCount: 2 }],
    ["POST", rentalsPath, walkInBody],
  ] as const);
});

test("check-in routes reject foreign origins before authentication", async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [
    ["POST", checkInPath(1)],
    ["POST", rentalsPath],
  ] as const);
});

test("booked check-in rejects invalid identifiers and bodies before storage access", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidIds(
    base,
    badIds,
    [{ path: checkInPath, method: "POST", body: { guestCount: 2 } }],
    { cookie },
  );
  await expectInvalidBodies(
    base,
    "POST",
    checkInPath(1),
    [
      {},
      { guestCount: 0 },
      { guestCount: 2.5 },
      { guestCount: "2" },
      { guestCount: 2, extra: true },
    ],
    cookie,
  );
});

test("walk-in check-in accepts ISO timestamps with explicit timezone offsets", () => {
  const parsed = walkInCheckIn.parse({
    ...walkInBody,
    expectedCheckoutAt: "2026-12-20T18:00:00+07:00",
  });
  assert.equal(parsed.expectedCheckoutAt, "2026-12-20T18:00:00+07:00");
});

test("walk-in check-in rejects invalid bodies before storage access", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(
    base,
    "POST",
    rentalsPath,
    [
      {},
      { ...walkInBody, roomId: 0 },
      { ...walkInBody, contactName: "   " },
      { ...walkInBody, phone: "not-a-phone" },
      { ...walkInBody, guestCount: 0 },
      { ...walkInBody, guestCount: 256 },
      { ...walkInBody, expectedCheckoutAt: "2026-12-20 11:00" },
      { ...walkInBody, extra: true },
    ],
    cookie,
  );
});

test("OpenAPI documents the booked check-in endpoint and its refusals", async (context) => {
  const base = await serve(createApp(), context);
  const document = await openApiDocument(base);
  const operations = openApiStaffOnlyOperations(
    document,
    "/api/v1/bookings/{bookingId}/check-in",
    ["post"],
  );
  const operation = operations.post;
  assert.ok(operation);
  assert.deepEqual(operation.security, [{ staffCookie: [] }]);
  assert.match(operation.description ?? "", /CHECK_IN_NOT_ALLOWED/);
  assert.match(operation.description ?? "", /sales\.manage/);

  const requestSchema =
    operation.requestBody?.content["application/json"]?.schema;
  assert.ok(requestSchema?.properties);
  assert.deepEqual(sortedKeys(requestSchema.properties), ["guestCount"]);

  for (const status of ["201", "400", "401", "403", "404", "409", "422", "500"]) {
    assert.ok(operation.responses[status], status);
  }
  const result = operation.responses["201"]?.content?.["application/json"]?.schema;
  assert.ok(result?.properties);
  assert.deepEqual(sortedKeys(result.properties), [...ROOM_RENTAL_PROPERTY_NAMES]);

  const conflict = operation.responses["409"]?.description ?? "";
  for (const code of [
    "CHECK_IN_NOT_ALLOWED",
    "SHIFT_NOT_OPEN",
    "ROOM_OCCUPIED",
    "ROOM_NOT_READY",
    "SLOT_CONFLICT",
  ]) {
    assert.match(conflict, new RegExp(code));
  }
  assert.match(operation.responses["422"]?.description ?? "", /ROOM_UNAVAILABLE/);
});

test("OpenAPI documents the walk-in endpoint, its body, and its refusals", async (context) => {
  const base = await serve(createApp(), context);
  const document = await openApiDocument(base);
  const operations = openApiStaffOnlyOperations(document, rentalsPath, ["post"]);
  const operation = operations.post;
  assert.ok(operation);
  assert.deepEqual(operation.security, [{ staffCookie: [] }]);
  assert.match(operation.description ?? "", /sales\.manage/);
  assert.match(operation.description ?? "", /ORIGIN_REJECTED/);

  const requestSchema =
    operation.requestBody?.content["application/json"]?.schema;
  assert.ok(requestSchema?.properties);
  assert.deepEqual(sortedKeys(requestSchema.properties), [
    "contactName",
    "expectedCheckoutAt",
    "guestCount",
    "phone",
    "roomId",
  ]);
  assert.deepEqual(requestSchema.required, [
    "roomId",
    "expectedCheckoutAt",
    "contactName",
    "phone",
    "guestCount",
  ]);

  const result = operation.responses["201"]?.content?.["application/json"]?.schema;
  assert.ok(result?.properties);
  assert.deepEqual(sortedKeys(result.properties), [...ROOM_RENTAL_PROPERTY_NAMES]);
  assert.match(operation.responses["400"]?.description ?? "", /INVALID_TIME_RANGE/);
  assert.match(operation.responses["403"]?.description ?? "", /ORIGIN_REJECTED/);
  assert.match(operation.responses["409"]?.description ?? "", /SHIFT_NOT_OPEN/);
  assert.match(operation.responses["422"]?.description ?? "", /ROOM_UNAVAILABLE/);
});

test("OpenAPI extends the staff booking view and keeps guest views neutral", async (context) => {
  const base = await serve(createApp(), context);
  const document = await openApiDocument(base);

  const calendar = openApiStaffOnlyOperations(document, bookingsPath, ["get"]);
  const calendarItem = (calendar.get as DocumentedOperation).responses["200"]
    ?.content?.["application/json"]?.schema?.properties?.items?.items
    ?.properties;
  assert.ok(calendarItem);
  assert.deepEqual(calendarItem.allowedActions?.items?.enum, [
    ...BOOKING_STAFF_ACTIONS,
  ]);
  assert.deepEqual(calendarItem.checkInBlocker?.enum, [
    ...BOOKING_CHECK_IN_BLOCKERS,
  ]);
  assert.equal(calendarItem.checkInBlocker?.nullable, true);
  assert.deepEqual(sortedKeys(calendarItem.rental?.properties ?? {}), [
    "id",
    "status",
  ]);
  assert.deepEqual(calendarItem.rental?.properties?.status?.enum, [
    ...ROOM_RENTAL_STATUSES,
  ]);
  assert.equal(calendarItem.rental?.nullable, true);

  const lookup = document.paths["/api/v1/public/room-bookings/lookup"]?.post;
  const lookupItem = lookup?.responses["200"]?.content?.["application/json"]
    ?.schema?.properties?.bookings?.items?.properties;
  assert.ok(lookupItem);
  assert.ok("checkInBlocker" in lookupItem);
  assert.ok("rental" in lookupItem);
  assert.equal("allowedActions" in lookupItem, false);
});
