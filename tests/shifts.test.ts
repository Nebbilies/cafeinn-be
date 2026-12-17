import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { ApiError } from "../src/common/api-error.ts";
import { authorize } from "../src/modules/auth/auth.service.ts";
import { SHIFTS_MANAGE_PERMISSION } from "../src/modules/shifts/constants/shifts.constants.ts";
import {
  closeShiftSchema,
  currentShiftOutput,
  handoverPreviewOutput,
  openShiftSchema,
  shiftCashMovementInput,
  shiftCashMovementOutput,
  shiftCloseOutput,
  shiftOutput,
} from "../src/modules/shifts/shifts.schema.ts";
import { fakeAuthTx, staff } from "./support/auth-fixture.ts";
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectStaffSessionRequired,
  openApiStaffOnlyOperations,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const openPath = "/api/v1/shifts/open";
const movementPath = "/api/v1/shifts/current/cash-movements";
const currentPath = "/api/v1/shifts/current";
const previewPath = "/api/v1/shifts/handover-preview";
const closePath = "/api/v1/shifts/7/close";
const sessionCookie = "cafeinn_session=" + "a".repeat(64);

const validMovementBody = {
  kind: "CASH_IN",
  amount: 50_000,
  reason: "Change top-up",
};

const invalidMovementBodies: readonly unknown[] = [
  { ...validMovementBody, amount: 0 },
  { ...validMovementBody, amount: -1 },
  { ...validMovementBody, amount: 1.5 },
  { ...validMovementBody, amount: 4_294_967_296 },
  { ...validMovementBody, amount: Number.MAX_SAFE_INTEGER },
  { ...validMovementBody, amount: "1000" },
  { ...validMovementBody, kind: "SALE" },
  { ...validMovementBody, reason: "   " },
  { ...validMovementBody, reason: "x".repeat(256) },
  { kind: "CASH_IN", amount: 1_000 },
  { ...validMovementBody, unexpected: true },
  "not-an-object",
];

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

const validMovement = {
  id: 11,
  shiftId: 7,
  kind: "CASH_IN",
  amount: 50_000,
  reason: "Change top-up",
  employeeId: 3,
  createdAt: "2026-12-17T02:00:00.000Z",
};

const pendingHandover = {
  orders: [
    {
      id: 21,
      serviceType: "TAKEAWAY",
      status: "OPEN",
      totalAmount: 100_000,
      collectedAmount: 60_000,
      remainingAmount: 40_000,
      createdAt: "2026-12-17T02:10:00.000Z",
    },
  ],
  roomRentals: [
    {
      id: 31,
      roomId: 5,
      roomBookingId: null,
      contactName: "Lan",
      checkedInAt: "2026-12-17T02:20:00.000Z",
      expectedCheckoutAt: "2026-12-17T04:20:00.000Z",
      totalAmount: 40_000,
      collectedAmount: 10_000,
      remainingAmount: 30_000,
    },
  ],
  refundRequests: [
    {
      id: 41,
      allocationId: 51,
      status: "APPROVED",
      amount: 5_000,
      reason: "Wrong drink",
      createdAt: "2026-12-17T02:30:00.000Z",
    },
  ],
  reconciliationTransactions: [
    {
      id: 61,
      receivedInShiftId: 7,
      kind: "COLLECTION",
      method: "BANK_TRANSFER",
      amount: 70_000,
      status: "RECONCILIATION_REQUIRED",
      createdAt: "2026-12-17T02:40:00.000Z",
    },
  ],
};

const validCurrentShift = {
  shift: validShift,
  expectedCash: 60_000,
  cash: {
    cashCollections: { count: 1, total: 30_000 },
    cashRefunds: { count: 0, total: 0 },
    bankTransferCollections: { count: 1, total: 15_000 },
    bankTransferRefunds: { count: 0, total: 0 },
    cashIn: { count: 1, total: 50_000 },
    cashOut: { count: 1, total: 20_000 },
    movements: [validMovement],
  },
  pendingHandover,
};

const validPreview = {
  shiftOpen: false,
  currentShift: null,
  previousClosedShift: {
    id: 6,
    employeeId: 2,
    previousShiftId: null,
    openedAt: "2026-12-16T01:00:00.000Z",
    closedAt: "2026-12-16T09:00:00.000Z",
    openingCashAdjustment: 0,
    countedCash: 130_000,
  },
  previousCountedCash: 130_000,
  preservedHandover: pendingHandover,
  pendingHandover,
};

/** A room rental without a final charge, as captured by a close handover. */
const pendingHandoverWithOpenRental = {
  ...pendingHandover,
  roomRentals: [
    ...pendingHandover.roomRentals,
    {
      id: 32,
      roomId: 5,
      roomBookingId: null,
      contactName: null,
      checkedInAt: "2026-12-17T03:00:00.000Z",
      expectedCheckoutAt: "2026-12-17T05:00:00.000Z",
      totalAmount: null,
      collectedAmount: 0,
      remainingAmount: null,
    },
  ],
};

const validClose = {
  shift: {
    ...validShift,
    closedAt: "2026-12-17T09:00:00.000Z",
    countedCash: 60_000,
  },
  expectedCash: 60_000,
  countedCash: 60_000,
  difference: 0,
  explanation: null,
  handover: pendingHandover,
};

test("anonymous shift opens require a staff session and are never cached", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ["POST", openPath, { openingCashAdjustment: 0 }],
    ["POST", openPath, undefined],
    ["POST", movementPath, validMovementBody],
    ["GET", currentPath, undefined],
    ["GET", previewPath, undefined],
    ["POST", closePath, { countedCash: 0 }],
    ["POST", closePath, undefined],
  ] as const);
});

test("shift opens reject foreign origins before authentication and validation", async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [
    ["POST", openPath],
    ["POST", movementPath],
    ["POST", closePath],
  ]);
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

test("drawer control requires the sales.manage grant", async () => {
  const { tx, refreshes } = fakeAuthTx(staff(["reports.read"]));
  await assert.rejects(
    () => authorize(tx, "a".repeat(64), SHIFTS_MANAGE_PERMISSION),
    (error: unknown) =>
      error instanceof ApiError && error.status === 403 && error.code === "FORBIDDEN",
  );
  assert.deepEqual(refreshes, []);
});

test("drawer cash movements require an open shift, a positive unsigned amount, and a reason", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(
    base,
    "POST",
    movementPath,
    invalidMovementBodies,
    sessionCookie,
  );
  assert.deepEqual(
    shiftCashMovementInput.parse({ ...validMovementBody, reason: "  float top-up  " }),
    { ...validMovementBody, reason: "float top-up" },
  );
  assert.equal(
    shiftCashMovementInput.parse({ ...validMovementBody, amount: 4_294_967_295 }).amount,
    4_294_967_295,
  );
  for (const invalid of invalidMovementBodies) {
    assert.equal(
      shiftCashMovementInput.safeParse(invalid).success,
      false,
      JSON.stringify(invalid),
    );
  }
});

test("the movement, current-shift, and handover-preview responses expose their full shape", () => {
  assert.equal(shiftCashMovementOutput.safeParse(validMovement).success, true);
  for (const invalid of [
    { ...validMovement, kind: "SALE" },
    { ...validMovement, amount: -1 },
    { ...validMovement, extra: true },
  ]) {
    assert.equal(shiftCashMovementOutput.safeParse(invalid).success, false, JSON.stringify(invalid));
  }

  assert.equal(currentShiftOutput.safeParse(validCurrentShift).success, true);
  assert.equal(
    currentShiftOutput.safeParse({ ...validCurrentShift, expectedCash: -5_000 }).success,
    true,
  );
  for (const invalid of [
    { ...validCurrentShift, expectedCash: 1.5 },
    { ...validCurrentShift, cash: { ...validCurrentShift.cash, cashIn: { count: 0 } } },
    {
      ...validCurrentShift,
      pendingHandover: { ...pendingHandover, orders: [{ ...pendingHandover.orders[0], status: "PAID" }] },
    },
    { ...validCurrentShift, extra: true },
  ]) {
    assert.equal(currentShiftOutput.safeParse(invalid).success, false, JSON.stringify(invalid));
  }

  assert.equal(handoverPreviewOutput.safeParse(validPreview).success, true);
  assert.equal(
    handoverPreviewOutput.safeParse({
      ...validPreview,
      shiftOpen: true,
      currentShift: validShift,
      previousClosedShift: null,
      previousCountedCash: 0,
      preservedHandover: null,
    }).success,
    true,
  );
  for (const invalid of [
    { ...validPreview, previousCountedCash: -1 },
    { ...validPreview, preservedHandover: { orders: [{ id: 1 }] } },
    { ...validPreview, extra: true },
  ]) {
    assert.equal(handoverPreviewOutput.safeParse(invalid).success, false, JSON.stringify(invalid));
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

test("OpenAPI documents drawer movements, the current shift, and the handover preview", async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(base + "/api-docs.json")).json();

  const movement = openApiStaffOnlyOperations(document, movementPath, ["post"]).post;
  assert.match(movement.description, /sales\.manage/);
  assert.equal(movement.requestBody.required, true);
  const body = movement.requestBody.content["application/json"].schema;
  assert.deepEqual(body.required.sort((left: string, right: string) => left.localeCompare(right)), [
    "amount",
    "kind",
    "reason",
  ]);
  assert.equal(body.properties.kind.type, "string");
  assert.deepEqual(body.properties.kind.enum, ["CASH_IN", "CASH_OUT"]);
  assert.equal(body.properties.amount.minimum, 1);
  assert.equal(body.properties.amount.maximum, 4_294_967_295);
  assert.equal(body.properties.reason.maxLength, 255);
  assert.equal(body.properties.reason.minLength, 1);
  for (const status of [400, 401, 403, 409, 500]) {
    assert.ok(movement.responses[status], String(status));
  }
  assert.match(movement.responses["409"].description, /SHIFT_NOT_OPEN/);
  assert.match(movement.responses["409"].description, /SHIFT_WRITE_CONFLICT/);
  const recorded = movement.responses["201"].content["application/json"].schema;
  assert.equal(recorded.additionalProperties, false);
  assert.ok(recorded.required.includes("shiftId"));

  const current = openApiStaffOnlyOperations(document, currentPath, ["get"]).get;
  assert.match(current.description, /sales\.manage/);
  for (const status of [200, 401, 403, 409, 500]) {
    assert.ok(current.responses[status], String(status));
  }
  assert.match(current.responses["409"].description, /SHIFT_NOT_OPEN/);
  const currentSchema = current.responses["200"].content["application/json"].schema;
  assert.equal(currentSchema.additionalProperties, false);
  assert.ok(currentSchema.required.includes("expectedCash"));
  assert.ok(currentSchema.required.includes("pendingHandover"));
  assert.ok(currentSchema.required.includes("cash"));

  const preview = openApiStaffOnlyOperations(document, previewPath, ["get"]).get;
  assert.match(preview.description, /sales\.manage/);
  for (const status of [200, 401, 403, 500]) {
    assert.ok(preview.responses[status], String(status));
  }
  const previewSchema = preview.responses["200"].content["application/json"].schema;
  assert.equal(previewSchema.additionalProperties, false);
  assert.ok(previewSchema.required.includes("previousCountedCash"));
  assert.ok(previewSchema.required.includes("preservedHandover"));
  assert.ok(previewSchema.required.includes("pendingHandover"));
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});

test("shift closes reject invalid counted cash, explanations, identifiers, and bodies", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(
    base,
    "POST",
    closePath,
    [
      {},
      { countedCash: -1 },
      { countedCash: 1.5 },
      { countedCash: "1000" },
      { countedCash: 4_294_967_296 },
      { countedCash: Number.MAX_SAFE_INTEGER },
      { countedCash: 0, explanation: "x".repeat(256) },
      { countedCash: 0, explanation: 42 },
      { countedCash: 0, unexpected: true },
      "not-an-object",
    ],
    sessionCookie,
  );

  const invalidPaths = ["/api/v1/shifts/0/close", "/api/v1/shifts/not-a-number/close"];
  await Promise.all(
    invalidPaths.map(async (path) => {
      const response = await fetch(base + path, {
        method: "POST",
        headers: { cookie: sessionCookie, "content-type": "application/json" },
        body: JSON.stringify({ countedCash: 0 }),
      });
      assert.equal(response.status, 400, path);
      assert.equal((await response.json()).error.code, "INVALID_INPUT", path);
    }),
  );
});

test("the close payload spans the unsigned 32-bit range and trims the explanation", () => {
  assert.deepEqual(closeShiftSchema.parse({ countedCash: 0 }), { countedCash: 0 });
  assert.equal(
    closeShiftSchema.parse({ countedCash: 4_294_967_295 }).countedCash,
    4_294_967_295,
  );
  assert.deepEqual(
    closeShiftSchema.parse({ countedCash: 1_000, explanation: "  Short by 1,000  " }),
    { countedCash: 1_000, explanation: "Short by 1,000" },
  );
  assert.equal(
    closeShiftSchema.parse({ countedCash: 1_000, explanation: "   " }).explanation,
    "",
  );
  for (const invalid of [
    { countedCash: -1 },
    { countedCash: 1.5 },
    { countedCash: 4_294_967_296 },
    { countedCash: 1_000, explanation: "x".repeat(256) },
    { countedCash: 1_000, explanation: null },
  ]) {
    assert.equal(closeShiftSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
});

test("the close response shape carries the reconciliation and the captured handover", () => {
  assert.equal(shiftCloseOutput.safeParse(validClose).success, true);
  assert.equal(
    shiftCloseOutput.safeParse({ ...validClose, difference: -4_000, explanation: "Short" }).success,
    true,
  );
  assert.equal(
    shiftCloseOutput.safeParse({
      ...validClose,
      handover: pendingHandoverWithOpenRental,
    }).success,
    true,
  );
  for (const invalid of [
    { ...validClose, difference: 1.5 },
    { ...validClose, countedCash: -1 },
    { ...validClose, handover: { orders: [{ id: 1 }] } },
    { ...validClose, extra: true },
  ]) {
    assert.equal(shiftCloseOutput.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
});

test("OpenAPI documents the shift close path, schemas, security, and error codes", async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(base + "/api-docs.json")).json();
  const detail = openApiStaffOnlyOperations(document, "/api/v1/shifts/{id}/close", ["post"]);
  const operation = detail.post;

  assert.match(operation.description, /sales\.manage/);
  assert.match(operation.description, /SHIFT_ALREADY_CLOSED/);
  assert.deepEqual(operation.parameters, [
    {
      in: "path",
      name: "id",
      required: true,
      schema: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
    },
  ]);
  assert.equal(operation.requestBody.required, true);
  const request = operation.requestBody.content["application/json"].schema;
  assert.equal(request.additionalProperties, false);
  assert.deepEqual(request.required, ["countedCash"]);
  assert.equal(request.properties.countedCash.type, "integer");
  assert.equal(request.properties.countedCash.minimum, 0);
  assert.equal(request.properties.countedCash.maximum, 4_294_967_295);
  assert.equal(request.properties.explanation.type, "string");
  assert.equal(request.properties.explanation.maxLength, 255);

  const closed = operation.responses["200"].content["application/json"].schema;
  assert.equal(closed.additionalProperties, false);
  for (const field of [
    "shift",
    "expectedCash",
    "countedCash",
    "difference",
    "explanation",
    "handover",
  ]) {
    assert.ok(closed.required.includes(field), field);
  }
  for (const status of [400, 401, 403, 404, 409, 500]) {
    assert.ok(operation.responses[status], String(status));
  }
  assert.match(operation.responses["404"].description, /SHIFT_NOT_FOUND/);
  assert.match(operation.responses["409"].description, /SHIFT_ALREADY_CLOSED/);
  assert.match(operation.responses["409"].description, /SHIFT_WRITE_CONFLICT/);
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});
