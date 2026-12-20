import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { MAX_SIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import {
  RENTAL_READY_BLOCKERS,
  RENTALS_MANAGE_PERMISSION,
} from "../src/modules/rentals/rentals.constants.ts";
import {
  expectForeignOriginRejected,
  expectInvalidIds,
  expectStaffSessionRequired,
  openApiStaffOnlyOperations,
  ROOM_RENTAL_PROPERTY_NAMES,
  sortedKeys,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const readyPath = "/api/v1/room-rentals/1/ready";
const cookie = "cafeinn_session=" + "a".repeat(64);
const badIds = ["0", "-1", "abc", "1.5", String(MAX_SIGNED_INT + 1)];

test("rental ready confirmation requires a staff session and rejects foreign origins before auth", async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [["POST", readyPath]]);
  await expectStaffSessionRequired(base, [["POST", readyPath]]);
});

test("rental ready confirmation rejects invalid rental IDs", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidIds(
    base,
    badIds,
    [{ path: (id) => `/api/v1/room-rentals/${id}/ready`, method: "POST" }],
    { cookie },
  );
});

type OpenApiSchema = {
  properties?: Record<string, OpenApiSchema>;
  items?: { enum?: string[] };
};

type OpenApiOperation = {
  description?: string;
  responses: Record<
    string,
    {
      description?: string;
      content?: { "application/json"?: { schema?: OpenApiSchema } };
    }
  >;
};

test("OpenAPI documents POST /api/v1/room-rentals/{id}/ready with blockers and staff security", async (context) => {
  const base = await serve(createApp(), context);
  const response = await fetch(`${base}/api-docs.json`);
  assert.equal(response.status, 200);
  const document = (await response.json()) as {
    paths: Record<string, { post?: OpenApiOperation }>;
  };

  const operation = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}/ready",
    ["post"],
  ).post;
  assert.ok(operation);
  assert.match(operation.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));
  for (const status of ["200", "400", "401", "403", "404", "409", "500"]) {
    assert.ok(operation.responses[status], `ready ${status}`);
  }
  assert.match(operation.responses["403"]?.description ?? "", /ORIGIN_REJECTED/);
  assert.match(operation.responses["409"]?.description ?? "", /ROOM_NOT_READY_TO_CONFIRM/);
  assert.match(operation.responses["409"]?.description ?? "", /RENTAL_TRANSFER_CHANGED/);

  const responseSchema =
    operation.responses["200"]?.content?.["application/json"]?.schema;
  assert.deepEqual(
    sortedKeys(responseSchema?.properties ?? {}),
    [...ROOM_RENTAL_PROPERTY_NAMES],
  );

  const conflictProps =
    operation.responses["409"]?.content?.["application/json"]?.schema?.properties
      ?.error?.properties;
  assert.ok(conflictProps);
  assert.deepEqual(sortedKeys(conflictProps), [
    "code",
    "message",
    "readyBlockers",
  ]);
  assert.deepEqual(conflictProps.readyBlockers?.items?.enum, [
    ...RENTAL_READY_BLOCKERS,
  ]);
});
