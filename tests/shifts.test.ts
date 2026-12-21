import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { ApiError } from "../src/common/api-error.ts";
import { authorize } from "../src/modules/auth/auth.service.ts";
import {
  SHIFTS_MANAGE_PERMISSION,
  SHIFTS_REPORT_PERMISSION,
} from "../src/modules/shifts/constants/shifts.constants.ts";
import {
  closeShiftSchema,
  currentShiftOutput,
  handoverPreviewOutput,
  listShiftsQuery,
  openShiftSchema,
  shiftCashMovementInput,
  shiftCashMovementOutput,
  shiftCloseOutput,
  shiftDetailOutput,
  shiftHistoryOutput,
  shiftOutput,
} from "../src/modules/shifts/shifts.schema.ts";
import { fakeAuthTx, staff } from "./support/auth-fixture.ts";
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectInvalidQueries,
  expectStaffSessionRequired,
  openApiParameters,
  openApiStaffOnlyOperations,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const listPath = "/api/v1/shifts";
const detailPath = "/api/v1/shifts/7";
const openPath = "/api/v1/shifts/open";
const movementPath = "/api/v1/shifts/current/cash-movements";
const currentPath = "/api/v1/shifts/current";
const previewPath = "/api/v1/shifts/handover-preview";
const closePath = "/api/v1/shifts/7/close";
const sessionCookie = "cafeinn_session=" + "a".repeat(64);

const validMovementBody = {
  shiftId: 7,
  requestId: "ab26c409-1e4f-4c35-846b-6ed46a05ab26",
  kind: "CASH_IN",
  amount: 50_000,
  reason: "Change top-up",
};

async function expectInvalidPaths(
  base: string,
  paths: readonly string[],
  init: RequestInit,
): Promise<void> {
  await Promise.all(
    paths.map(async (path) => {
      const response = await fetch(base + path, init);
      assert.equal(response.status, 400, path);
      assert.equal((await response.json()).error.code, "INVALID_INPUT", path);
    }),
  );
}

const invalidMovementBodies: readonly unknown[] = [
  { ...validMovementBody, shiftId: 0 },
  { ...validMovementBody, requestId: "no-key" },
  { ...validMovementBody, requestId: undefined },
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

const revision = "a".repeat(64);

const validCurrentShift = {
  revision,
  shift: validShift,
  expectedCash: 60_000,
  cash: {
    cashCollections: { count: 1, total: 30_000 },
    cashReconciliationRequired: { count: 0, total: 0 },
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
  revision,
  previousReconciliation: null,
  acceptedHandover: null,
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

const validHistoryRow = {
  ...validClose.shift,
  employee: { id: validShift.employeeId, fullName: "Floor Staff" },
  status: "CLOSED",
};

const validHistoryPage = {
  items: [validHistoryRow],
  pagination: { page: 1, pageSize: 10, totalItems: 1, totalPages: 1 },
};

const validDetail = {
  closedByEmployeeId: null,
  closedByEmployee: null,
  shift: validClose.shift,
  employee: { id: validShift.employeeId, fullName: "Floor Staff" },
  expectedCash: 60_000,
  countedCash: 60_000,
  difference: 0,
  explanation: null,
  cash: validCurrentShift.cash,
  handover: pendingHandover,
};

// Every shift path, including the list and detail reads, answers 401 before any
// identifier parsing. The static /current and /handover-preview handlers are
// proven ahead of /:id by the shift history reads in the database suite.
test("anonymous shift endpoints require a staff session and are never cached", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ["POST", openPath, { openingCashAdjustment: 0 }],
    ["POST", openPath, undefined],
    ["POST", movementPath, validMovementBody],
    ["GET", listPath, undefined],
    ["GET", currentPath, undefined],
    ["GET", previewPath, undefined],
    ["GET", detailPath, undefined],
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
  assert.deepEqual(openShiftSchema.parse({ revision }), { revision, openingCashAdjustment: 0 });
  assert.equal(openShiftSchema.parse({ revision, openingCashAdjustment: 0 }).openingCashAdjustment, 0);
  assert.equal(
    openShiftSchema.parse({ revision, openingCashAdjustment: 2_147_483_647 }).openingCashAdjustment,
    2_147_483_647,
  );
  for (const invalid of [-1, 1.5, 2_147_483_648, "0"]) {
    assert.equal(
      openShiftSchema.safeParse({ revision, openingCashAdjustment: invalid }).success,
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
      pendingHandover: { ...pendingHandover, orders: [{ ...pendingHandover.orders[0], status: "CANCELLED" }] },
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
  assert.equal(operation.requestBody.required, true);
  const request = operation.requestBody.content["application/json"].schema;
  assert.equal(request.additionalProperties, false);
  assert.deepEqual(request.required, ["revision"]);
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
  assert.match(operation.responses["409"].description, /SHIFT_PREVIEW_CHANGED/);
  assert.match(operation.responses["409"].description, /SHIFT_WRITE_CONFLICT/);

  assert.equal(document.paths["/api/v1/shifts/close"], undefined);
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
    "requestId",
    "shiftId",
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
  assert.match(movement.responses["409"].description, /SHIFT_REQUEST_CONFLICT/);
  assert.match(movement.responses["409"].description, /SHIFT_TARGET_CHANGED/);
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

  await expectInvalidPaths(
    base,
    ["/api/v1/shifts/0/close", "/api/v1/shifts/not-a-number/close"],
    {
      method: "POST",
      headers: { cookie: sessionCookie, "content-type": "application/json" },
      body: JSON.stringify({ countedCash: 0 }),
    },
  );
});

test("the close payload spans the unsigned 32-bit range and trims the explanation", () => {
  assert.deepEqual(closeShiftSchema.parse({ revision, countedCash: 0 }), { revision, countedCash: 0 });
  assert.equal(
    closeShiftSchema.parse({ revision, countedCash: 4_294_967_295 }).countedCash,
    4_294_967_295,
  );
  assert.deepEqual(
    closeShiftSchema.parse({ revision, countedCash: 1_000, explanation: "  Short by 1,000  " }),
    { revision, countedCash: 1_000, explanation: "Short by 1,000" },
  );
  assert.equal(
    closeShiftSchema.parse({ revision, countedCash: 1_000, explanation: "   " }).explanation,
    "",
  );
  for (const invalid of [
    { countedCash: -1 },
    { countedCash: 1.5 },
    { countedCash: 4_294_967_296 },
    { countedCash: 1_000, explanation: "x".repeat(256) },
    { countedCash: 1_000, explanation: null },
  ]) {
    assert.equal(closeShiftSchema.safeParse({ revision, ...invalid }).success, false, JSON.stringify(invalid));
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
  assert.deepEqual(request.required, ["revision", "countedCash"]);
  assert.equal(request.properties.countedCash.type, "integer");
  assert.equal(request.properties.countedCash.minimum, 0);
  assert.equal(request.properties.countedCash.maximum, 4_294_967_295);
  assert.equal(request.properties.explanation.type, "string");
  assert.equal(request.properties.explanation.maxLength, 255);

  const closed = operation.responses["200"].content["application/json"].schema;
  assert.equal(closed.additionalProperties, false);
  const closedRequired = new Set<string>(closed.required);
  for (const field of [
    "shift",
    "expectedCash",
    "countedCash",
    "difference",
    "explanation",
    "handover",
  ]) {
    assert.ok(closedRequired.has(field), field);
  }
  for (const status of [400, 401, 403, 404, 409, 500]) {
    assert.ok(operation.responses[status], String(status));
  }
  assert.match(operation.responses["404"].description, /SHIFT_NOT_FOUND/);
  assert.match(operation.responses["409"].description, /SHIFT_ALREADY_CLOSED/);
  assert.match(operation.responses["409"].description, /SHIFT_PREVIEW_CHANGED/);
  assert.match(operation.responses["409"].description, /SHIFT_WRITE_CONFLICT/);
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});

test("shift history rejects invalid pagination, filters, sort, and identifiers", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidQueries(
    base,
    listPath,
    [
      "page=0",
      "page=-1",
      "page=1.5",
      "page=abc",
      "pageSize=0",
      "pageSize=51",
      "pageSize=abc",
      "page=2147483647&pageSize=50",
      "from=not-an-instant",
      "to=not-an-instant",
      "from=2026-12-18T00:00:00.000Z&to=2026-12-17T00:00:00.000Z",
      "from=2026-12-17T00:00:00.000Z&to=2026-12-17T00:00:00.000Z",
      "employeeId=0",
      "employeeId=abc",
      "status=PAID",
      "sortBy=employeeId",
      "sortOrder=sideways",
      "unexpected=1",
    ],
    sessionCookie,
  );

  await expectInvalidPaths(
    base,
    ["/api/v1/shifts/0", "/api/v1/shifts/not-a-number", "/api/v1/shifts/2147483648"],
    { headers: { cookie: sessionCookie } },
  );
});

test("the shift history query defaults to the newest opened shift on one page", () => {
  assert.deepEqual(listShiftsQuery.parse({}), {
    page: 1,
    pageSize: 10,
    sortBy: "openedAt",
    sortOrder: "desc",
  });
  assert.deepEqual(
    listShiftsQuery.parse({
      page: "3",
      pageSize: "50",
      from: "2026-12-17T00:00:00.000Z",
      to: "2026-12-18T00:00:00.000Z",
      employeeId: "3",
      status: "OPEN",
      sortBy: "closedAt",
      sortOrder: "asc",
    }),
    {
      page: 3,
      pageSize: 50,
      from: "2026-12-17T00:00:00.000Z",
      to: "2026-12-18T00:00:00.000Z",
      employeeId: "3",
      status: "OPEN",
      sortBy: "closedAt",
      sortOrder: "asc",
    },
  );
  for (const invalid of [
    { page: "0" },
    { pageSize: "51" },
    { from: "2026-12-18T00:00:00.000Z", to: "2026-12-17T00:00:00.000Z" },
    { employeeId: "0" },
    { status: "PAID" },
    { sortBy: "employeeId" },
    { sortOrder: "sideways" },
  ]) {
    assert.equal(listShiftsQuery.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
});

test("the shift history and detail responses expose the reporting shape", () => {
  assert.equal(shiftHistoryOutput.safeParse(validHistoryPage).success, true);
  assert.equal(
    shiftHistoryOutput.safeParse({
      items: [
        { ...validHistoryRow, closedAt: null, countedCash: null, status: "OPEN" },
      ],
      pagination: { page: 2, pageSize: 10, totalItems: 11, totalPages: 2 },
    }).success,
    true,
  );
  for (const invalid of [
    { ...validHistoryPage, items: [{ ...validHistoryRow, status: "DRAWER" }] },
    { ...validHistoryPage, items: [{ ...validHistoryRow, employee: { id: 3 } }] },
    { ...validHistoryPage, items: [{ ...validHistoryRow, extra: true }] },
    { ...validHistoryPage, pagination: { ...validHistoryPage.pagination, totalPages: -1 } },
  ]) {
    assert.equal(shiftHistoryOutput.safeParse(invalid).success, false, JSON.stringify(invalid));
  }

  assert.equal(shiftDetailOutput.safeParse(validDetail).success, true);
  assert.equal(
    shiftDetailOutput.safeParse({
      ...validDetail,
      shift: validShift,
      expectedCash: 0,
      countedCash: null,
      difference: null,
      handover: null,
    }).success,
    true,
  );
  for (const invalid of [
    { ...validDetail, difference: 1.5 },
    { ...validDetail, countedCash: -1 },
    { ...validDetail, handover: { orders: [{ id: 1 }] } },
    { ...validDetail, cash: { ...validDetail.cash, movements: [{}] } },
    { ...validDetail, employee: { id: 3, fullName: "Floor Staff", role: "ADMIN" } },
    { ...validDetail, extra: true },
  ]) {
    assert.equal(shiftDetailOutput.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
});

test("shift history requires reports.read and grants no drawer control", async () => {
  const denied = fakeAuthTx(staff([SHIFTS_MANAGE_PERMISSION]));
  await assert.rejects(
    () => authorize(denied.tx, "a".repeat(64), SHIFTS_REPORT_PERMISSION),
    (error: unknown) =>
      error instanceof ApiError && error.status === 403 && error.code === "FORBIDDEN",
  );
  assert.deepEqual(denied.refreshes, [], "a denied read grants no session refresh");

  const allowed = fakeAuthTx(staff([SHIFTS_REPORT_PERMISSION]));
  const actor = await authorize(allowed.tx, "a".repeat(64), SHIFTS_REPORT_PERMISSION);
  assert.equal(actor.id, 7);
  assert.equal(allowed.refreshes.length, 1);
});

test("OpenAPI documents the shift history list and detail paths", async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(base + "/api-docs.json")).json();

  const listed = openApiStaffOnlyOperations(document, listPath, ["get"]).get;
  assert.match(listed.description, /reports\.read/);
  const parameters = openApiParameters(listed);
  assert.equal(parameters.page.default, 1);
  assert.equal(parameters.pageSize.default, 10);
  assert.equal(parameters.pageSize.maximum, 50);
  assert.equal(parameters.sortBy.default, "openedAt");
  assert.equal(parameters.sortOrder.default, "desc");
  assert.deepEqual(parameters.status.enum, ["OPEN", "CLOSED"]);
  assert.deepEqual(parameters.sortBy.enum, ["openedAt", "closedAt", "id"]);
  assert.deepEqual(parameters.sortOrder.enum, ["asc", "desc"]);
  assert.equal(parameters.employeeId.type, "string");
  for (const status of [400, 401, 403, 500]) {
    assert.ok(listed.responses[status], String(status));
  }
  assert.match(listed.responses["403"].description, /reports\.read/);
  const page = listed.responses["200"].content["application/json"].schema;
  assert.ok(page.required.includes("items"));
  assert.ok(page.required.includes("pagination"));
  assert.deepEqual(page.properties.items.items.properties.status.enum, ["OPEN", "CLOSED"]);

  const detail = openApiStaffOnlyOperations(document, "/api/v1/shifts/{id}", ["get"]).get;
  assert.match(detail.description, /reports\.read/);
  assert.deepEqual(detail.parameters, [
    {
      in: "path",
      name: "id",
      required: true,
      schema: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
    },
  ]);
  for (const status of [400, 401, 403, 404, 500]) {
    assert.ok(detail.responses[status], String(status));
  }
  assert.match(detail.responses["404"].description, /SHIFT_NOT_FOUND/);
  const found = detail.responses["200"].content["application/json"].schema;
  assert.equal(found.additionalProperties, false);
  const foundRequired = new Set<string>(found.required);
  for (const field of [
    "shift",
    "employee",
    "expectedCash",
    "countedCash",
    "difference",
    "explanation",
    "cash",
    "handover",
  ]) {
    assert.ok(foundRequired.has(field), field);
  }
  assert.equal((await fetch(base + "/api-docs/")).status, 200);
});

test("handover schemas and OpenAPI accept nullable receivedInShiftId for reconciliation rows", async (context) => {
  const nullShiftHandover = {
    ...pendingHandover,
    reconciliationTransactions: [
      {
        ...pendingHandover.reconciliationTransactions[0],
        receivedInShiftId: null,
      },
    ],
  };
  const parsed = currentShiftOutput.parse({
    ...validCurrentShift,
    pendingHandover: nullShiftHandover,
  });
  assert.equal(parsed.pendingHandover.reconciliationTransactions[0].receivedInShiftId, null);

  const base = await serve(createApp(), context);
  const document = await (await fetch(base + "/api-docs.json")).json();
  const currentSchema =
    document.paths["/api/v1/shifts/current"].get.responses["200"].content["application/json"].schema;
  const txField =
    currentSchema.properties.pendingHandover.properties.reconciliationTransactions.items.properties
      .receivedInShiftId;
  assert.equal(txField.nullable, true);
});
