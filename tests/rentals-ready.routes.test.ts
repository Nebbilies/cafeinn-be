import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import {
  RENTAL_READY_BLOCKERS,
  RENTALS_MANAGE_PERMISSION,
} from "../src/modules/rentals/rentals.constants.ts";
import {
  assertOperationResponses,
  expectForeignOriginRejected,
  expectInvalidIds,
  expectStaffSessionRequired,
  fetchOpenApiDocument,
  INVALID_RESOURCE_IDS,
  openApiStaffOnlyOperations,
  ROOM_RENTAL_PROPERTY_NAMES,
  sortedKeys,
  TEST_STAFF_COOKIE,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const readyPath = "/api/v1/room-rentals/1/ready";

test("rental ready confirmation requires a staff session and rejects foreign origins before auth", async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [["POST", readyPath]]);
  await expectStaffSessionRequired(base, [["POST", readyPath]]);
});

test("rental ready confirmation rejects invalid rental IDs", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidIds(
    base,
    INVALID_RESOURCE_IDS,
    [{ path: (id) => `/api/v1/room-rentals/${id}/ready`, method: "POST" }],
    { cookie: TEST_STAFF_COOKIE },
  );
});

test("OpenAPI documents POST /api/v1/room-rentals/{id}/ready with blockers and staff security", async (context) => {
  const base = await serve(createApp(), context);
  const document = await fetchOpenApiDocument(base);

  const operation = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}/ready",
    ["post"],
  ).post;
  assert.ok(operation);
  assert.match(operation.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));
  assertOperationResponses(
    operation,
    ["200", "400", "401", "403", "404", "409", "500"],
    "ready",
  );
  assert.match(operation.responses["403"]?.description ?? "", /ORIGIN_REJECTED/);
  assert.match(operation.responses["409"]?.description ?? "", /ROOM_NOT_READY_TO_CONFIRM/);
  assert.match(operation.responses["409"]?.description ?? "", /RENTAL_TRANSFER_CHANGED/);

  const responseSchema =
    operation.responses["200"]?.content?.["application/json"]?.schema;
  assert.deepEqual(
    sortedKeys(responseSchema?.properties ?? {}),
    [...ROOM_RENTAL_PROPERTY_NAMES],
  );

  const conflictError =
    operation.responses["409"]?.content?.["application/json"]?.schema?.properties
      ?.error;
  const conflictProps = conflictError?.properties;
  assert.ok(conflictProps);
  assert.deepEqual(sortedKeys(conflictProps), [
    "code",
    "message",
    "readyBlockers",
  ]);
  assert.equal(conflictError.required?.includes("readyBlockers") ?? false, false);
  assert.deepEqual(conflictProps.readyBlockers?.items?.enum, [
    ...RENTAL_READY_BLOCKERS,
  ]);
});
