import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { RENTALS_MANAGE_PERMISSION } from "../src/modules/rentals/rentals.constants.ts";
import { roomRentalDto } from "../src/modules/rentals/rentals.schema.ts";
import {
  assertOperationResponses,
  assertZodSchemaMatches,
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectInvalidIds,
  expectStaffSessionRequired,
  fetchOpenApiDocument,
  INVALID_RESOURCE_IDS,
  openApiStaffOnlyOperations,
  sortedKeys,
  TEST_STAFF_COOKIE,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const extendPath = "/api/v1/room-rentals/1/extend";
const validTarget = "2026-12-20T05:30:00.000Z";

test("rental extension requires a staff session", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ["POST", extendPath, { expectedCheckoutAt: validTarget }],
  ]);
});

test("rental extension rejects foreign origins before authentication", async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [["POST", extendPath]]);
});

test("rental extension rejects invalid rental IDs and request bodies", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidIds(
    base,
    INVALID_RESOURCE_IDS,
    [
      {
        path: (id) => `/api/v1/room-rentals/${id}/extend`,
        method: "POST",
        body: { expectedCheckoutAt: validTarget },
      },
    ],
    { cookie: TEST_STAFF_COOKIE },
  );
  await expectInvalidBodies(
    base,
    "POST",
    extendPath,
    [
      {},
      null,
      { expectedCheckoutAt: "not-an-instant" },
      { expectedCheckoutAt: 42 },
      { expectedCheckoutAt: validTarget, reason: 5 },
      { expectedCheckoutAt: validTarget, reason: "x".repeat(256) },
      { expectedCheckoutAt: validTarget, extra: true },
    ],
    TEST_STAFF_COOKIE,
  );
});

test("OpenAPI documents POST /api/v1/room-rentals/{id}/extend with RoomRental DTO and staff security", async (context) => {
  const base = await serve(createApp(), context);
  const document = await fetchOpenApiDocument(base);
  const operation = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}/extend",
    ["post"],
  ).post;
  assert.ok(operation);
  assert.match(operation.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));

  assertOperationResponses(
    operation,
    ["200", "400", "401", "403", "404", "409", "500"],
    "rental extend",
  );
  assert.match(operation.responses["400"]?.description ?? "", /INVALID_EXTENSION/);
  assert.match(operation.responses["403"]?.description ?? "", /ORIGIN_REJECTED/);
  assert.match(operation.responses["409"]?.description ?? "", /RENTAL_NOT_IN_USE/);
  assert.match(operation.responses["409"]?.description ?? "", /SLOT_CONFLICT/);

  const requestBody = operation.requestBody;
  assert.equal(requestBody?.required, true);
  const requestSchema = requestBody?.content?.["application/json"]?.schema;
  assert.deepEqual(sortedKeys(requestSchema?.properties ?? {}), [
    "expectedCheckoutAt",
    "reason",
  ]);
  assert.deepEqual(requestSchema?.required, ["expectedCheckoutAt"]);

  assertZodSchemaMatches(
    operation.responses["200"]?.content?.["application/json"]?.schema,
    roomRentalDto,
  );
});
