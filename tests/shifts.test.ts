import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { openShiftSchema, shiftOutput } from "../src/modules/shifts/shifts.schema.ts";
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectStaffSessionRequired,
  openApiStaffOnlyOperations,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const openPath = "/api/v1/shifts/open";
const sessionCookie = "cafeinn_session=" + "a".repeat(64);

const validShift = {
  id: 7,
  employeeId: 3,
  previousShiftId: null,
  openedAt: "2026-12-17T01:00:00.000Z",
  closedAt: null,
  openingCashAdjustment: 0,
  openingBalance: 0,
  countedCash: null,
};

test("anonymous shift opens require a staff session and are never cached", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ["POST", openPath, { openingCashAdjustment: 0 }],
    ["POST", openPath, undefined],
  ] as const);
});

test("shift opens reject foreign origins before authentication and validation", async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [["POST", openPath]]);
});

test("shift opens reject negative, fractional, non-numeric, unknown, and overflowing adjustments", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(
    base,
    "POST",
    openPath,
    [
      { openingCashAdjustment: -1 },
      { openingCashAdjustment: 1.5 },
      { openingCashAdjustment: "1000" },
      { openingCashAdjustment: 2_147_483_648 },
      { openingCashAdjustment: Number.MAX_SAFE_INTEGER },
      { openingCashAdjustment: null },
      { openingCashAdjustment: 0, reason: "unexpected field" },
      "not-an-object",
    ],
    sessionCookie,
  );
});

test("the opening cash adjustment defaults to zero and spans the signed 32-bit range", () => {
  assert.deepEqual(openShiftSchema.parse({}), { openingCashAdjustment: 0 });
  assert.equal(openShiftSchema.parse({ openingCashAdjustment: 0 }).openingCashAdjustment, 0);
  assert.equal(
    openShiftSchema.parse({ openingCashAdjustment: 2_147_483_647 }).openingCashAdjustment,
    2_147_483_647,
  );
  for (const invalid of [-1, 1.5, 2_147_483_648, "0"]) {
    assert.equal(
      openShiftSchema.safeParse({ openingCashAdjustment: invalid }).success,
      false,
      String(invalid),
    );
  }
});

test("the shift response shape exposes custody, chaining, and the derived opening balance", () => {
  assert.equal(shiftOutput.safeParse(validShift).success, true);
  assert.equal(
    shiftOutput.safeParse({ ...validShift, previousShiftId: 6, openingBalance: 130_000 }).success,
    true,
  );
  for (const invalid of [
    { ...validShift, openingBalance: -1 },
    { ...validShift, countedCash: -5 },
    { ...validShift, openedAt: "2026-12-17 01:00:00" },
    { ...validShift, extra: true },
  ]) {
    assert.equal(shiftOutput.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
});

test("OpenAPI documents the shift open path, schemas, security, and error codes", async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(base + "/api-docs.json")).json();
  const detail = openApiStaffOnlyOperations(document, openPath, ["post"]);
  const operation = detail.post;

  assert.match(operation.description, /sales\.manage/);
  assert.equal(operation.requestBody.required, false);
  const request = operation.requestBody.content["application/json"].schema;
  assert.equal(request.additionalProperties, false);
  assert.equal(request.properties.openingCashAdjustment.default, 0);
  assert.equal(request.properties.openingCashAdjustment.minimum, 0);
  assert.equal(request.properties.openingCashAdjustment.maximum, 2_147_483_647);
  assert.equal(request.properties.openingCashAdjustment.type, "integer");

  const created = operation.responses["201"].content["application/json"].schema;
  assert.equal(created.additionalProperties, false);
  assert.ok(created.required.includes("openingBalance"));
  assert.ok(created.required.includes("previousShiftId"));
  for (const status of [400, 401, 403, 409, 500]) {
    assert.ok(operation.responses[status], String(status));
  }
  assert.match(operation.responses["409"].description, /SHIFT_ALREADY_OPEN/);
  assert.match(operation.responses["409"].description, /SHIFT_WRITE_CONFLICT/);

  assert.equal(document.paths["/api/v1/shifts/close"], undefined);
  assert.equal(document.paths["/api/v1/shifts/{id}"], undefined);
  assert.ok(document.tags.some((tag: { name: string }) => tag.name === "Shifts"));
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});
