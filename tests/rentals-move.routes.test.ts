import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { MAX_SIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import { RENTALS_MANAGE_PERMISSION } from "../src/modules/rentals/rentals.constants.ts";
import { MOVE_TARGET_REASONS } from "../src/modules/rentals/rentals.move.schema.ts";
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectInvalidIds,
  expectStaffSessionRequired,
  openApiStaffOnlyOperations,
  sortedKeys,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const rentalsPath = "/api/v1/room-rentals";
const cookie = "cafeinn_session=" + "a".repeat(64);
const badIds = ["0", "-1", "abc", "1.5", String(MAX_SIGNED_INT + 1)];

test("move routes require a staff session and reject foreign write origins before auth", async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [["POST", `${rentalsPath}/1/move`]]);
  await expectStaffSessionRequired(base, [
    ["GET", `${rentalsPath}/1/move-options`],
    ["POST", `${rentalsPath}/1/move`, { roomId: 2 }],
  ]);
});

test("move routes reject invalid IDs and invalid bodies with 400 INVALID_INPUT", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidIds(
    base,
    badIds,
    [
      { path: (id) => `${rentalsPath}/${id}/move-options`, method: "GET" },
      {
        path: (id) => `${rentalsPath}/${id}/move`,
        method: "POST",
        body: { roomId: 2 },
      },
    ],
    { cookie },
  );
  await expectInvalidBodies(
    base,
    "POST",
    `${rentalsPath}/1/move`,
    [
      {},
      { roomId: 0 },
      { roomId: -2 },
      { roomId: 1.5 },
      { roomId: "2" },
      { roomId: MAX_SIGNED_INT + 1 },
      { roomId: 2, reason: "   " },
      { roomId: 2, reason: "x".repeat(256) },
      { roomId: 2, extra: true },
    ],
    cookie,
  );
});

type OpenApiOperation = {
  description?: string;
  requestBody?: {
    required?: boolean;
    content?: {
      "application/json"?: {
        schema?: {
          required?: string[];
          properties?: Record<string, unknown>;
        };
      };
    };
  };
  responses: Record<
    string,
    {
      description?: string;
      content?: {
        "application/json"?: {
          schema?: {
            properties?: Record<
              string,
              {
                items?: { properties?: Record<string, { enum?: string[] }> };
                properties?: Record<string, { enum?: string[] }>;
              }
            >;
          };
        };
      };
    }
  >;
};

test("OpenAPI documents move-options and move endpoints with staff security and error codes", async (context) => {
  const base = await serve(createApp(), context);
  const response = await fetch(`${base}/api-docs.json`);
  assert.equal(response.status, 200);
  const document = (await response.json()) as {
    paths: Record<string, { get?: OpenApiOperation; post?: OpenApiOperation }>;
  };

  const optionsOp = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}/move-options",
    ["get"],
  ).get;
  assert.ok(optionsOp);
  assert.match(optionsOp.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));
  for (const status of ["200", "400", "401", "403", "404", "409", "500"]) {
    assert.ok(optionsOp.responses[status], `move-options ${status}`);
  }
  const optionsSchema =
    optionsOp.responses["200"]?.content?.["application/json"]?.schema;
  assert.ok(optionsSchema?.properties);
  assert.deepEqual(sortedKeys(optionsSchema.properties), [
    "currentCharge",
    "rooms",
  ]);
  const optionRoomProps = optionsSchema.properties.rooms?.items?.properties;
  assert.ok(optionRoomProps);
  assert.deepEqual(sortedKeys(optionRoomProps), [
    "available",
    "capacity",
    "code",
    "id",
    "name",
    "reason",
  ]);
  const reasonEnum = optionRoomProps.reason as
    | { enum?: string[]; anyOf?: { enum?: string[] }[] }
    | undefined;
  const values =
    reasonEnum?.enum ?? reasonEnum?.anyOf?.find((entry) => entry.enum)?.enum;
  assert.deepEqual(values, [...MOVE_TARGET_REASONS]);

  const moveOp = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}/move",
    ["post"],
  ).post;
  assert.ok(moveOp);
  assert.match(moveOp.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));
  for (const status of ["200", "400", "401", "403", "404", "409", "500"]) {
    assert.ok(moveOp.responses[status], `move ${status}`);
  }
  const bodySchema =
    moveOp.requestBody?.content?.["application/json"]?.schema;
  assert.equal(moveOp.requestBody?.required, true);
  assert.deepEqual(sortedKeys(bodySchema?.properties ?? {}), [
    "reason",
    "roomId",
  ]);
  const resultSchema =
    moveOp.responses["200"]?.content?.["application/json"]?.schema;
  assert.ok(resultSchema?.properties);
  assert.deepEqual(sortedKeys(resultSchema.properties), ["from", "to"]);

  const conflictProps =
    moveOp.responses["409"]?.content?.["application/json"]?.schema?.properties
      ?.error?.properties;
  assert.ok(conflictProps);
  assert.deepEqual(sortedKeys(conflictProps), ["code", "message", "reason"]);
  assert.match(moveOp.responses["409"]?.description ?? "", /MOVE_TARGET_UNAVAILABLE/);
  assert.match(moveOp.responses["409"]?.description ?? "", /RENTAL_NOT_IN_USE/);
  assert.match(moveOp.responses["409"]?.description ?? "", /SHIFT_NOT_OPEN/);
  assert.match(moveOp.responses["400"]?.description ?? "", /INVALID_TIME_RANGE/);
});
