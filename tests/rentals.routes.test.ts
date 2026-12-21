import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import {
  RENTAL_ALLOWED_ACTIONS,
  RENTAL_CHECK_IN_TYPES,
  RENTAL_END_REASONS,
  RENTAL_ORDER_STATUSES,
  RENTAL_READY_BLOCKERS,
  RENTALS_MANAGE_PERMISSION,
  ROOM_RENTAL_STATUSES,
} from "../src/modules/rentals/rentals.constants.ts";
import {
  assertOperationResponses,
  expectInvalidIds,
  expectStaffSessionRequired,
  fetchOpenApiDocument,
  INVALID_RESOURCE_IDS,
  openApiStaffOnlyOperations,
  ROOM_RENTAL_ORDER_PROPERTY_NAMES,
  ROOM_RENTAL_PROPERTY_NAMES,
  sortedKeys,
  TEST_STAFF_COOKIE,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const rentalsPath = "/api/v1/room-rentals";

test("rental routes require a staff session", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [["GET", `${rentalsPath}/1`]]);
});

test("rental detail rejects invalid IDs with 400 INVALID_INPUT", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidIds(
    base,
    INVALID_RESOURCE_IDS,
    [{ path: (id) => `${rentalsPath}/${id}`, method: "GET" }],
    { cookie: TEST_STAFF_COOKIE },
  );
});

test("OpenAPI documents GET /api/v1/room-rentals/{id} with RoomRental DTO and staff security", async (context) => {
  const base = await serve(createApp(), context);
  const document = await fetchOpenApiDocument(base);
  const operation = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}",
    ["get"],
  ).get;
  assert.ok(operation);
  assert.match(operation.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));
  assertOperationResponses(
    operation,
    ["200", "400", "401", "403", "404", "500"],
    "rental detail",
  );
  const schema =
    operation.responses["200"]?.content?.["application/json"]?.schema;
  assert.ok(schema?.properties);
  assert.deepEqual(sortedKeys(schema.properties), [...ROOM_RENTAL_PROPERTY_NAMES]);
  assert.deepEqual(schema.properties.checkInType?.enum, [...RENTAL_CHECK_IN_TYPES]);
  assert.deepEqual(schema.properties.status?.enum, [...ROOM_RENTAL_STATUSES]);
  assert.deepEqual(schema.properties.endReason?.enum, [...RENTAL_END_REASONS]);
  assert.deepEqual(schema.properties.readyBlockers?.items?.enum, [...RENTAL_READY_BLOCKERS]);
  assert.deepEqual(schema.properties.allowedActions?.items?.enum, [...RENTAL_ALLOWED_ACTIONS]);

  const rawOrder = schema.properties.order;
  assert.ok(rawOrder);
  const orderSchema =
    rawOrder.properties === undefined
      ? rawOrder.anyOf?.find((variant) => variant.type === "object")
      : rawOrder;
  assert.ok(orderSchema?.properties, "order schema properties");
  assert.deepEqual(sortedKeys(orderSchema.properties), [
    ...ROOM_RENTAL_ORDER_PROPERTY_NAMES,
  ]);
  assert.deepEqual(orderSchema.properties.status?.enum, [...RENTAL_ORDER_STATUSES]);
});
