import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { checkoutPreviewDto } from "../src/modules/rentals/rentals.checkout.schema.ts";
import { RENTALS_MANAGE_PERMISSION } from "../src/modules/rentals/rentals.constants.ts";
import { roomRentalDto } from "../src/modules/rentals/rentals.schema.ts";
import {
  assertOperationResponses,
  assertZodSchemaMatches,
  expectForeignOriginRejected,
  expectInvalidIds,
  expectStaffSessionRequired,
  fetchOpenApiDocument,
  INVALID_RESOURCE_IDS,
  openApiStaffOnlyOperations,
  sortedKeys,
  TEST_STAFF_COOKIE,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const rentalsPath = "/api/v1/room-rentals";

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
    INVALID_RESOURCE_IDS,
    [
      { path: (id) => `${rentalsPath}/${id}/checkout-preview`, method: "GET" },
      { path: (id) => `${rentalsPath}/${id}/check-out`, method: "POST" },
    ],
    { cookie: TEST_STAFF_COOKIE },
  );
});

test("OpenAPI documents checkout-preview and check-out with staff security and error codes", async (context) => {
  const base = await serve(createApp(), context);
  const document = await fetchOpenApiDocument(base);
  const statuses = ["200", "400", "401", "403", "404", "409", "500"];

  const previewOp = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}/checkout-preview",
    ["get"],
  ).get;
  assert.ok(previewOp);
  assert.match(previewOp.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));
  assertOperationResponses(previewOp, statuses, "checkout-preview");
  assert.match(previewOp.responses["409"]?.description ?? "", /RENTAL_NOT_IN_USE/);
  assert.match(previewOp.responses["409"]?.description ?? "", /CHECKOUT_FAILED/);
  assert.match(previewOp.responses["404"]?.description ?? "", /RENTAL_NOT_FOUND/);

  const previewSchema =
    previewOp.responses["200"]?.content?.["application/json"]?.schema;
  assertZodSchemaMatches(previewSchema, checkoutPreviewDto);
  assert.deepEqual(sortedKeys(previewSchema?.properties ?? {}), [
    "actualMinutes",
    "at",
    "billableMinutes",
    "itemsAmount",
    "roomCharge",
    "total",
  ]);

  const checkOutOp = openApiStaffOnlyOperations(
    document,
    "/api/v1/room-rentals/{id}/check-out",
    ["post"],
  ).post;
  assert.ok(checkOutOp);
  assert.match(checkOutOp.description ?? "", new RegExp(RENTALS_MANAGE_PERMISSION));
  assertOperationResponses(checkOutOp, statuses, "check-out");
  assert.match(checkOutOp.responses["403"]?.description ?? "", /ORIGIN_REJECTED/);
  assert.match(checkOutOp.responses["409"]?.description ?? "", /CHECKOUT_FAILED/);
  assert.match(checkOutOp.responses["409"]?.description ?? "", /SHIFT_NOT_OPEN/);
  assert.match(checkOutOp.responses["404"]?.description ?? "", /RENTAL_NOT_FOUND/);

  assertZodSchemaMatches(
    checkOutOp.responses["200"]?.content?.["application/json"]?.schema,
    roomRentalDto,
  );
});
