import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { createApp } from "../src/app.ts";
import { MAX_SIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import { RENTALS_MANAGE_PERMISSION } from "../src/modules/rentals/rentals.constants.ts";
import { roomRentalDto } from "../src/modules/rentals/rentals.schema.ts";
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectInvalidIds,
  expectStaffSessionRequired,
  openApiStaffOnlyOperations,
  sortedKeys,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const extendPath = "/api/v1/room-rentals/1/extend";
const cookie = "cafeinn_session=" + "a".repeat(64);
const badIds = ["0", "-1", "abc", "1.5", String(MAX_SIGNED_INT + 1)];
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
    badIds,
    [
      {
        path: (id) => `/api/v1/room-rentals/${id}/extend`,
        method: "POST",
        body: { expectedCheckoutAt: validTarget },
      },
    ],
    { cookie },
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
    cookie,
  );
});

test("OpenAPI documents POST /api/v1/room-rentals/{id}/extend with RoomRental DTO and staff security", async (context) => {
  const base = await serve(createApp(), context);
  const response = await fetch(`${base}/api-docs.json`);
  assert.equal(response.status, 200);

  type Schema = {
    properties?: Record<string, unknown>;
    required?: string[];
  };
  type Operation = {
    description?: string;
    requestBody?: {
      required?: boolean;
      content?: { "application/json"?: { schema?: Schema } };
    };
    responses: Record<
      string,
      { description?: string; content?: { "application/json"?: { schema?: Schema } } }
    >;
  };
  const document = (await response.json()) as {
    paths: Record<string, { post?: Operation }>;
  };

  const operation = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}/extend",
    ["post"],
  ).post;
  assert.ok(operation);
  assert.match(operation.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));

  const statuses = ["200", "400", "401", "403", "404", "409", "500"];
  for (const status of statuses) {
    assert.ok(operation.responses[status], status);
  }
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

  const responseSchema = operation.responses["200"]?.content?.["application/json"]?.schema;
  const expectedSchema = z.toJSONSchema(roomRentalDto, {
    target: "openapi-3.0",
    io: "output",
  }) as Schema;
  assert.deepEqual(
    sortedKeys(responseSchema?.properties ?? {}),
    sortedKeys(expectedSchema.properties ?? {}),
  );
  assert.deepEqual(
    [...(responseSchema?.required ?? [])].sort((left, right) => left.localeCompare(right)),
    [...(expectedSchema.required ?? [])].sort((left, right) => left.localeCompare(right)),
  );
});
