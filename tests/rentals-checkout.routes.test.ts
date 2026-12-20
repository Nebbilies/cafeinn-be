import assert from "node:assert/strict";
import test from "node:test";
import { z } from "zod";
import { createApp } from "../src/app.ts";
import { MAX_SIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import { checkoutPreviewDto } from "../src/modules/rentals/rentals.checkout.schema.ts";
import { RENTALS_MANAGE_PERMISSION } from "../src/modules/rentals/rentals.constants.ts";
import { roomRentalDto } from "../src/modules/rentals/rentals.schema.ts";
import {
  expectForeignOriginRejected,
  expectInvalidIds,
  expectStaffSessionRequired,
  openApiStaffOnlyOperations,
  sortedKeys,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const rentalsPath = "/api/v1/room-rentals";
const cookie = "cafeinn_session=" + "a".repeat(64);
const badIds = ["0", "-1", "abc", "1.5", String(MAX_SIGNED_INT + 1)];

test("checkout routes require a staff session and reject foreign write origins before auth", async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [["POST", `${rentalsPath}/1/check-out`]]);
  await expectStaffSessionRequired(base, [
    ["GET", `${rentalsPath}/1/checkout-preview`],
    ["POST", `${rentalsPath}/1/check-out`],
  ]);
});

test("checkout routes reject invalid rental IDs with 400 INVALID_INPUT", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidIds(
    base,
    badIds,
    [
      { path: (id) => `${rentalsPath}/${id}/checkout-preview`, method: "GET" },
      { path: (id) => `${rentalsPath}/${id}/check-out`, method: "POST" },
    ],
    { cookie },
  );
});

type Schema = {
  properties?: Record<string, unknown>;
  required?: string[];
};

type Operation = {
  description?: string;
  security?: unknown;
  responses: Record<
    string,
    { description?: string; content?: { "application/json"?: { schema?: Schema } } }
  >;
};

test("OpenAPI documents checkout-preview and check-out with staff security and error codes", async (context) => {
  const base = await serve(createApp(), context);
  const response = await fetch(`${base}/api-docs.json`);
  assert.equal(response.status, 200);
  const document = (await response.json()) as {
    paths: Record<string, { get?: Operation; post?: Operation }>;
  };
  const statuses = ["200", "400", "401", "403", "404", "409", "500"];

  const previewOp = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}/checkout-preview",
    ["get"],
  ).get;
  assert.ok(previewOp);
  assert.match(previewOp.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));
  for (const status of statuses) {
    assert.ok(previewOp.responses[status], `checkout-preview ${status}`);
  }
  assert.match(previewOp.responses["409"]?.description ?? "", /RENTAL_NOT_IN_USE/);
  assert.match(previewOp.responses["409"]?.description ?? "", /CHECKOUT_FAILED/);
  assert.match(previewOp.responses["404"]?.description ?? "", /RENTAL_NOT_FOUND/);

  const expectedPreview = z.toJSONSchema(checkoutPreviewDto, {
    target: "openapi-3.0",
    io: "output",
  }) as Schema;
  const previewSchema =
    previewOp.responses["200"]?.content?.["application/json"]?.schema;
  assert.deepEqual(
    sortedKeys(previewSchema?.properties ?? {}),
    sortedKeys(expectedPreview.properties ?? {}),
  );
  assert.deepEqual(sortedKeys(previewSchema?.properties ?? {}), [
    "actualMinutes",
    "at",
    "billableMinutes",
    "itemsAmount",
    "roomCharge",
    "total",
  ]);
  const requiredPreview = [...(previewSchema?.required ?? [])].sort((left, right) =>
    left.localeCompare(right),
  );
  const expectedRequiredPreview = [...(expectedPreview.required ?? [])].sort(
    (left, right) => left.localeCompare(right),
  );
  assert.deepEqual(requiredPreview, expectedRequiredPreview);

  const checkOutOp = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}/check-out",
    ["post"],
  ).post;
  assert.ok(checkOutOp);
  assert.match(checkOutOp.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));
  for (const status of statuses) {
    assert.ok(checkOutOp.responses[status], `check-out ${status}`);
  }
  assert.match(checkOutOp.responses["403"]?.description ?? "", /ORIGIN_REJECTED/);
  assert.match(checkOutOp.responses["409"]?.description ?? "", /CHECKOUT_FAILED/);
  assert.match(checkOutOp.responses["409"]?.description ?? "", /SHIFT_NOT_OPEN/);
  assert.match(checkOutOp.responses["404"]?.description ?? "", /RENTAL_NOT_FOUND/);

  const expectedRental = z.toJSONSchema(roomRentalDto, {
    target: "openapi-3.0",
    io: "output",
  }) as Schema;
  const rentalSchema =
    checkOutOp.responses["200"]?.content?.["application/json"]?.schema;
  assert.deepEqual(
    sortedKeys(rentalSchema?.properties ?? {}),
    sortedKeys(expectedRental.properties ?? {}),
  );
});
