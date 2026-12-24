import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { formatOrderCode } from "../src/common/utils/order-code.ts";
import {
  chargeAdjustmentCreationOutput,
  chargeAdjustmentListOutput,
  chargeAdjustmentOutput,
} from "../src/modules/charge-adjustments/charge-adjustments.schema.ts";
import { fakeAuthTx, staff } from "./support/auth-fixture.ts";
import {
  assertOperationResponses,
  assertZodSchemaMatches,
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectInvalidIds,
  expectInvalidQueries,
  expectStaffSessionRequired,
  fetchOpenApiDocument,
  INVALID_RESOURCE_IDS,
  openApiStaffOnlyOperations,
  sortedKeys,
  TEST_STAFF_COOKIE,
  type OpenApiOperation,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const collectionPath = "/api/v1/charge-adjustments";
const detailPath = (id: string | number) => `${collectionPath}/${id}`;
const approvePath = (id: string | number) => `${detailPath(id)}/approve`;
const rejectPath = (id: string | number) => `${detailPath(id)}/reject`;
const decisionBody = { approvalBasis: "Manager confirmed the guest complaint." };

const validCreateBody = {
  eventSurchargeId: 11,
  reductionAmount: 20_000,
  reason: "Waived the surcharge for the booked guest.",
  requestKey: "adjustment-request-0001",
};

const PENDING_ROW = {
  id: 4,
  eventSurchargeId: 11,
  roomRentalId: null,
  reductionAmount: 20_000,
  reason: "Waived the surcharge for the booked guest.",
  status: "PENDING_APPROVAL",
  requestedById: 7,
  reviewerId: null,
  approvalBasis: null,
  reviewedAt: null,
  createdAt: new Date("2026-12-18T05:00:00.000Z"),
  updatedAt: new Date("2026-12-18T05:00:00.000Z"),
  requestedBy: { id: 7, fullName: "Floor Staff" },
  reviewer: null,
  eventSurcharge: { id: 11, amount: 50_000, orderId: 3 },
  roomRental: null,
};

const APPROVED_ROW = {
  ...PENDING_ROW,
  id: 5,
  eventSurchargeId: null,
  roomRentalId: 9,
  status: "APPROVED",
  reviewerId: 8,
  approvalBasis: "Manager confirmed the room was too hot.",
  reviewedAt: new Date("2026-12-18T06:00:00.000Z"),
  reviewer: { id: 8, fullName: "Duty Manager" },
  eventSurcharge: null,
  roomRental: { id: 9, amount: 50_000, roomChargeOrderId: 3 },
};

function stubAdjustmentDb(
  permissions: string[],
  options: {
    rows?: readonly unknown[];
    detail?: unknown;
    allocations?: readonly {
      amount: number;
      eventSurchargeId: number | null;
      roomRentalId: number | null;
    }[];
  } = {},
) {
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const auth = fakeAuthTx(staff(permissions)).tx;
  const rows = options.rows ?? [];
  const tx = {
    ...auth,
    chargeAdjustmentRequest: {
      findMany: async () => rows,
      count: async () => rows.length,
      findUnique: async ({ where }: { where: { id: number } }) =>
        where.id === (options.detail as { id?: number } | undefined)?.id
          ? options.detail
          : null,
    },
    paymentAllocation: { findMany: async () => options.allocations ?? [] },
  };
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (work: (transactionClient: typeof tx) => Promise<unknown>) =>
      work(tx),
  });
}

function post(base: string, path: string, body?: unknown) {
  return fetch(base + path, {
    method: "POST",
    headers: {
      cookie: TEST_STAFF_COOKIE,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function get(base: string, path: string) {
  return fetch(base + path, { headers: { cookie: TEST_STAFF_COOKIE } });
}

test("charge-adjustment routes require a staff session, trusted origins, and well-formed input", async (context) => {
  const base = await serve(createApp(), context);

  await expectStaffSessionRequired(base, [
    ["GET", collectionPath],
    ["POST", collectionPath, validCreateBody],
    ["GET", detailPath(1)],
    ["POST", approvePath(1), decisionBody],
    ["POST", rejectPath(1), decisionBody],
  ]);
  await expectForeignOriginRejected(base, [
    ["POST", collectionPath],
    ["POST", approvePath(1)],
    ["POST", rejectPath(1)],
  ]);
  await expectInvalidIds(
    base,
    [...INVALID_RESOURCE_IDS, "01"],
    [
      { path: detailPath },
      { path: approvePath, method: "POST", body: decisionBody },
      { path: rejectPath, method: "POST", body: decisionBody },
    ],
    { cookie: TEST_STAFF_COOKIE },
  );
  await expectInvalidQueries(
    base,
    collectionPath,
    ["page=0", "pageSize=51", "page=abc", "unknown=1"],
    TEST_STAFF_COOKIE,
  );
  await expectInvalidBodies(
    base,
    "POST",
    collectionPath,
    [
      {},
      { eventSurchargeId: 1, roomRentalId: 2, reductionAmount: 1_000, reason: "Two sources" },
      { eventSurchargeId: 1, roomRentalId: null, reductionAmount: 1_000, reason: "Null source" },
      { reductionAmount: 1_000, reason: "No source" },
      { eventSurchargeId: 1, reductionAmount: 0, reason: "Zero reduction" },
      { eventSurchargeId: 1, reductionAmount: -1_000, reason: "Negative reduction" },
      { eventSurchargeId: 1, reductionAmount: 1.5, reason: "Fractional reduction" },
      { eventSurchargeId: 1, reductionAmount: 1_000, reason: "   " },
      { eventSurchargeId: 1, reductionAmount: 1_000 },
      { eventSurchargeId: 1, reductionAmount: 1_000, reason: "Reason", requestKey: " padded" },
      { eventSurchargeId: 1, reductionAmount: 1_000, reason: "Reason", extra: true },
    ],
    TEST_STAFF_COOKIE,
  );
  await expectInvalidBodies(
    base,
    "POST",
    approvePath(1),
    [{}, { approvalBasis: "" }, { approvalBasis: "   " }, { approvalBasis: "   " + "a".repeat(256) }],
    TEST_STAFF_COOKIE,
  );
  await expectInvalidBodies(
    base,
    "POST",
    rejectPath(1),
    [{}, { approvalBasis: "  " }, { approvalBasis: "Basis", extra: true }],
    TEST_STAFF_COOKIE,
  );
});

test("charge-adjustment writes enforce refunds.request and refunds.approve server-side", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);

  stubAdjustmentDb(["sales.manage"]);
  const createDenied = await post(base, collectionPath, validCreateBody);
  assert.equal(createDenied.status, 403);
  assert.equal((await createDenied.json()).error.code, "FORBIDDEN");

  stubAdjustmentDb(["refunds.request"]);
  const approveDenied = await post(base, approvePath(4), decisionBody);
  assert.equal(approveDenied.status, 403);
  assert.equal((await approveDenied.json()).error.code, "FORBIDDEN");
  const rejectDenied = await post(base, rejectPath(4), decisionBody);
  assert.equal(rejectDenied.status, 403);
  assert.equal((await rejectDenied.json()).error.code, "FORBIDDEN");

  stubAdjustmentDb(["refunds.approve"]);
  const approveWithoutRequest = await post(base, collectionPath, validCreateBody);
  assert.equal(approveWithoutRequest.status, 403);
  assert.equal((await approveWithoutRequest.json()).error.code, "FORBIDDEN");
});

test("charge-adjustment reads return the source, amounts, requester, and decision", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);

  stubAdjustmentDb(["refunds.request"], {
    rows: [PENDING_ROW],
    detail: PENDING_ROW,
    allocations: [{ amount: 25_000, eventSurchargeId: 11, roomRentalId: null }],
  });
  const list = await get(base, collectionPath);
  assert.equal(list.status, 200);
  const page = chargeAdjustmentListOutput.parse(await list.json());
  assert.equal(page.pagination.totalItems, 1);
  assert.deepEqual(page.items[0], {
    id: 4,
    source: "EVENT_SURCHARGE",
    orderId: 3,
    orderCode: formatOrderCode(3),
    eventSurchargeId: 11,
    roomRentalId: null,
    amount: 50_000,
    collectedAmount: 25_000,
    reductionAmount: 20_000,
    reason: "Waived the surcharge for the booked guest.",
    status: "PENDING_APPROVAL",
    requestedById: 7,
    requestedByName: "Floor Staff",
    reviewerId: null,
    reviewerName: null,
    approvalBasis: null,
    reviewedAt: null,
    createdAt: "2026-12-18T05:00:00.000Z",
    updatedAt: "2026-12-18T05:00:00.000Z",
  });

  const detail = await get(base, detailPath(4));
  assert.equal(detail.status, 200);
  assert.equal(chargeAdjustmentOutput.parse(await detail.json()).collectedAmount, 25_000);

  const missing = await get(base, detailPath(999));
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, "CHARGE_ADJUSTMENT_NOT_FOUND");
});

test("charge-adjustment reads expose approved room-charge reductions", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);

  stubAdjustmentDb(["refunds.approve"], {
    rows: [APPROVED_ROW],
    detail: APPROVED_ROW,
    allocations: [{ amount: 30_000, eventSurchargeId: null, roomRentalId: 9 }],
  });
  const detail = await get(base, detailPath(5));
  assert.equal(detail.status, 200);
  const adjustment = chargeAdjustmentOutput.parse(await detail.json());
  assert.equal(adjustment.source, "ROOM_RENTAL");
  assert.equal(adjustment.roomRentalId, 9);
  assert.equal(adjustment.collectedAmount, 30_000);
  assert.equal(adjustment.status, "APPROVED");
  assert.equal(adjustment.reviewerName, "Duty Manager");
  assert.equal(adjustment.approvalBasis, "Manager confirmed the room was too hot.");
  assert.equal(adjustment.reviewedAt, "2026-12-18T06:00:00.000Z");
});

function operationOf(
  document: Awaited<ReturnType<typeof fetchOpenApiDocument>>,
  routePath: string,
  method: "get" | "post",
): OpenApiOperation {
  const route = openApiStaffOnlyOperations(document, routePath, [method]) as Record<
    string,
    OpenApiOperation | undefined
  >;
  const operation = route[method];
  assert.ok(operation, `${method.toUpperCase()} ${routePath}`);
  return operation;
}

test("OpenAPI documents every charge-adjustment operation, schema, and error code", async (context) => {
  const base = await serve(createApp(), context);
  const document = await fetchOpenApiDocument(base);

  const collection = openApiStaffOnlyOperations(document, collectionPath, [
    "get",
    "post",
  ]);
  const detail = operationOf(document, "/api/v1/charge-adjustments/{id}", "get");
  const approve = operationOf(
    document,
    "/api/v1/charge-adjustments/{id}/approve",
    "post",
  );
  const reject = operationOf(
    document,
    "/api/v1/charge-adjustments/{id}/reject",
    "post",
  );

  const listOperation = collection.get;
  const createOperation = collection.post;
  assert.ok(listOperation && createOperation);
  assert.match(listOperation.description ?? "", /refunds\.request/);
  assert.match(listOperation.description ?? "", /refunds\.approve/);
  assert.match(createOperation.description ?? "", /refunds\.request/);
  assert.match(approve.description ?? "", /refunds\.approve/);
  assert.match(reject.description ?? "", /refunds\.approve/);
  assert.match(
    createOperation.description ?? "",
    /CHARGE_ADJUSTMENT_REQUEST_CONFLICT/,
  );

  assertOperationResponses(
    createOperation,
    ["200", "201", "400", "401", "403", "404", "409", "500"],
    "POST /api/v1/charge-adjustments",
  );
  assert.match(createOperation.responses["200"].description ?? "", /Replayed/);
  for (const operation of [detail, approve, reject]) {
    assertOperationResponses(
      operation,
      ["200", "400", "401", "403", "404", "409", "500"],
      operation.summary ?? "operation",
    );
    assert.match(operation.responses["404"].description ?? "", /CHARGE_ADJUSTMENT_NOT_FOUND/);
    assert.match(operation.responses["409"].description ?? "", /CHARGE_ADJUSTMENT_NOT_PENDING/);
  }
  assert.match(
    createOperation.responses["409"].description ?? "",
    /CHARGE_ADJUSTMENT_EXCEEDS_UNCOLLECTED/,
  );

  assertZodSchemaMatches(
    listOperation.responses["200"].content?.["application/json"]?.schema,
    chargeAdjustmentListOutput,
  );
  assertZodSchemaMatches(
    createOperation.responses["201"].content?.["application/json"]?.schema,
    chargeAdjustmentCreationOutput,
  );
  assertZodSchemaMatches(
    detail.responses["200"].content?.["application/json"]?.schema,
    chargeAdjustmentOutput,
  );
  assertZodSchemaMatches(
    approve.responses["200"].content?.["application/json"]?.schema,
    chargeAdjustmentOutput,
  );
  assertZodSchemaMatches(
    reject.responses["200"].content?.["application/json"]?.schema,
    chargeAdjustmentOutput,
  );

  const bodySchema =
    createOperation.requestBody?.content?.["application/json"]?.schema;
  assert.deepEqual(sortedKeys(bodySchema?.properties ?? {}), [
    "eventSurchargeId",
    "reason",
    "reductionAmount",
    "requestKey",
    "roomRentalId",
  ]);
  assert.equal(bodySchema?.additionalProperties, false);
  assert.deepEqual(
    (listOperation.parameters ?? []).map((parameter) => parameter.name),
    ["page", "pageSize"],
  );
});
