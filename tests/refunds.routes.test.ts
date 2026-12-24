import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import {
  createRefundRequestOutput,
  itemCancellationOutput,
  orderCancellationOutput,
  refundExecutionOutput,
  refundRequestDto,
  refundRequestListOutput,
} from "../src/modules/refunds/refunds.schema.ts";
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
  openApiParameters,
  openApiStaffOnlyOperations,
  sortedKeys,
  TEST_STAFF_COOKIE,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const ordersPath = "/api/v1/orders";
const refundsPath = "/api/v1/refunds";
const itemCancellationPath = (orderId: string | number, itemId: string | number) =>
  `${ordersPath}/${orderId}/items/${itemId}/cancellations`;
const orderCancelPath = (orderId: string | number) => `${ordersPath}/${orderId}/cancel`;
const refundDetailPath = (id: string | number) => `${refundsPath}/${id}`;
const refundApprovePath = (id: string | number) => `${refundsPath}/${id}/approve`;
const refundRejectPath = (id: string | number) => `${refundsPath}/${id}/reject`;
const refundExecutePath = (id: string | number) => `${refundsPath}/${id}/execute`;
const refundReconcilePath = (id: string | number) => `${refundsPath}/${id}/reconcile`;

const validItemCancellationBody = {
  quantity: 1,
  reason: "Guest changed their mind",
  requestKey: "cancel-request-0001",
};
const validOrderCancelBody = { reason: "Guest left before service" };
const validCreateRefundBody = {
  allocationId: 12,
  amount: 25_000,
  reason: "Item unavailable after payment",
  returnedItems: [{ orderItemId: 4, quantity: 1 }],
  requestKey: "refund-request-0001",
};
const validDecisionBody = { approvalBasis: "Verified against POS order log" };
const validExecuteBody = {
  transferContent: "Refund order #7",
  requestKey: "refund-exec-0001",
};
const validReconcileSuccessBody = {
  outcome: "SUCCEEDED",
  bankReference: "FT-REFUND-0001",
  reconciliationNote: "Confirmed on bank statement",
};

const invalidItemCancellationBodies = [
  {},
  { ...validItemCancellationBody, quantity: 0 },
  { ...validItemCancellationBody, quantity: -1 },
  { ...validItemCancellationBody, quantity: 1.5 },
  { ...validItemCancellationBody, quantity: "1" },
  { ...validItemCancellationBody, quantity: 65_536 },
  { ...validItemCancellationBody, reason: "" },
  { ...validItemCancellationBody, reason: "   " },
  { ...validItemCancellationBody, reason: "a".repeat(256) },
  { ...validItemCancellationBody, reason: 7 },
  { ...validItemCancellationBody, requestKey: "" },
  { ...validItemCancellationBody, requestKey: " cancel-request-0001" },
  { ...validItemCancellationBody, requestKey: "cancel-request-0001 " },
  { ...validItemCancellationBody, requestKey: "a".repeat(129) },
  { ...validItemCancellationBody, unexpected: true },
  "not-an-object",
];

const invalidOrderCancelBodies = [
  {},
  { reason: "" },
  { reason: "   " },
  { reason: "a".repeat(256) },
  { reason: 7 },
  { reason: "Guest left", unexpected: true },
  "not-an-object",
];

const invalidCreateRefundBodies = [
  {},
  { ...validCreateRefundBody, allocationId: 0 },
  { ...validCreateRefundBody, allocationId: -1 },
  { ...validCreateRefundBody, allocationId: "12" },
  { ...validCreateRefundBody, amount: 0 },
  { ...validCreateRefundBody, amount: -500 },
  { ...validCreateRefundBody, amount: 12.5 },
  { ...validCreateRefundBody, amount: 4_294_967_296 },
  { ...validCreateRefundBody, reason: "" },
  { ...validCreateRefundBody, reason: "   " },
  { ...validCreateRefundBody, reason: "a".repeat(256) },
  { ...validCreateRefundBody, requestKey: " leading" },
  { ...validCreateRefundBody, requestKey: "trailing " },
  { ...validCreateRefundBody, requestKey: "a".repeat(129) },
  { ...validCreateRefundBody, returnedItems: [{ orderItemId: 4, quantity: 0 }] },
  {
    ...validCreateRefundBody,
    returnedItems: [
      { orderItemId: 4, quantity: 1 },
      { orderItemId: 4, quantity: 1 },
    ],
  },
  { ...validCreateRefundBody, returnedItems: [{ orderItemId: 4, quantity: 1, extra: true }] },
  { ...validCreateRefundBody, unexpected: true },
  "not-an-object",
];

const invalidDecisionBodies = [
  {},
  { approvalBasis: "" },
  { approvalBasis: "   " },
  { approvalBasis: "a".repeat(256) },
  { approvalBasis: 7 },
  { approvalBasis: "Valid basis", unexpected: true },
  "not-an-object",
];

const invalidExecuteBodies = [
  { transferContent: "" },
  { transferContent: "   " },
  { transferContent: "a".repeat(256) },
  { transferContent: 7 },
  { requestKey: "" },
  { requestKey: " leading" },
  { requestKey: "trailing " },
  { requestKey: "a".repeat(129) },
  { unexpected: true },
  "not-an-object",
];

const invalidReconcileBodies = [
  {},
  { outcome: "UNKNOWN" },
  { outcome: "SUCCEEDED" },
  { outcome: "SUCCEEDED", bankReference: "" },
  { outcome: "SUCCEEDED", bankReference: "   " },
  { outcome: "SUCCEEDED", bankReference: "a".repeat(51) },
  { outcome: "SUCCEEDED", bankReference: "FT-1", reconciliationNote: "   " },
  { outcome: "SUCCEEDED", bankReference: "FT-1", reconciliationNote: "a".repeat(256) },
  { outcome: "SUCCEEDED", bankReference: "FT-1", extra: true },
  { outcome: "FAILED" },
  { outcome: "FAILED", reason: "" },
  { outcome: "FAILED", reason: "   " },
  { outcome: "FAILED", reason: "a".repeat(256) },
  { outcome: "FAILED", reason: "Account closed", bankReference: "   " },
  { outcome: "FAILED", reason: "Account closed", bankReference: "a".repeat(51) },
  { outcome: "FAILED", reason: "Account closed", extra: true },
  "not-an-object",
];

const invalidRefundListQueries = [
  "page=0",
  "page=-1",
  "page=abc",
  "pageSize=0",
  "pageSize=51",
  "status=UNKNOWN",
  "allocationId=0",
  "allocationId=01",
  "orderId=abc",
  "sourceKind=TIPS",
  "extra=1",
];

function assertOperationMentionsErrors(
  operation: { responses: Record<string, { description?: string }> },
  codes: readonly string[],
) {
  const combined = Object.values(operation.responses)
    .map((response) => response.description ?? "")
    .join(" ");
  for (const code of codes) {
    assert.match(combined, new RegExp(code), code);
  }
}

function assertStrictBodyProperties(
  operation: { requestBody?: { content?: { "application/json"?: { schema?: { properties?: Record<string, unknown>; additionalProperties?: boolean } } } } },
  expected: readonly string[],
) {
  const schema = operation.requestBody?.content?.["application/json"]?.schema;
  assert.deepEqual(sortedKeys(schema?.properties ?? {}), expected);
  assert.equal(schema?.additionalProperties, false);
}

function stubStaffDb(permissions: readonly string[]) {
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const auth = fakeAuthTx(staff([...permissions]));
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (work: (transactionClient: typeof auth.tx) => Promise<unknown>) =>
      work(auth.tx),
  });
  return auth;
}

async function expectForbidden(
  base: string,
  method: "GET" | "POST",
  path: string,
  permissions: readonly string[],
  body?: unknown,
) {
  const auth = stubStaffDb(permissions);
  const response = await fetch(base + path, {
    method,
    headers: {
      cookie: TEST_STAFF_COOKIE,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  assert.equal(response.status, 403, `${method} ${path} with [${permissions.join(",")}]`);
  assert.equal((await response.json()).error.code, "FORBIDDEN");
  assert.deepEqual(auth.refreshes, []);
}

test("cancellation and refund endpoints require a staff session and reject foreign origins", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ["POST", itemCancellationPath(7, 3), validItemCancellationBody],
    ["POST", orderCancelPath(7), validOrderCancelBody],
    ["GET", refundsPath],
    ["POST", refundsPath, validCreateRefundBody],
    ["GET", refundDetailPath(7)],
    ["POST", refundApprovePath(7), validDecisionBody],
    ["POST", refundRejectPath(7), validDecisionBody],
    ["POST", refundExecutePath(7), validExecuteBody],
    ["POST", refundReconcilePath(7), validReconcileSuccessBody],
  ]);
  await expectForeignOriginRejected(base, [
    ["POST", itemCancellationPath(7, 3)],
    ["POST", orderCancelPath(7)],
    ["POST", refundsPath],
    ["POST", refundApprovePath(7)],
    ["POST", refundRejectPath(7)],
    ["POST", refundExecutePath(7)],
    ["POST", refundReconcilePath(7)],
  ]);
});

test("cancellation and refund endpoints validate identifiers, queries, and bodies", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidIds(
    base,
    [...INVALID_RESOURCE_IDS, "01"],
    [
      {
        path: (id) => itemCancellationPath(id, 3),
        method: "POST",
        body: validItemCancellationBody,
      },
      {
        path: (id) => itemCancellationPath(7, id),
        method: "POST",
        body: validItemCancellationBody,
      },
      {
        path: (id) => orderCancelPath(id),
        method: "POST",
        body: validOrderCancelBody,
      },
      { path: (id) => refundDetailPath(id), method: "GET" },
      { path: (id) => refundApprovePath(id), method: "POST", body: validDecisionBody },
      { path: (id) => refundRejectPath(id), method: "POST", body: validDecisionBody },
      { path: (id) => refundExecutePath(id), method: "POST", body: validExecuteBody },
      { path: (id) => refundReconcilePath(id), method: "POST", body: validReconcileSuccessBody },
    ],
    { cookie: TEST_STAFF_COOKIE },
  );
  await expectInvalidQueries(
    base,
    refundsPath,
    invalidRefundListQueries,
    TEST_STAFF_COOKIE,
  );
  await expectInvalidBodies(
    base,
    "POST",
    itemCancellationPath(7, 3),
    invalidItemCancellationBodies,
    TEST_STAFF_COOKIE,
  );
  await expectInvalidBodies(
    base,
    "POST",
    orderCancelPath(7),
    invalidOrderCancelBodies,
    TEST_STAFF_COOKIE,
  );
  await expectInvalidBodies(
    base,
    "POST",
    refundsPath,
    invalidCreateRefundBodies,
    TEST_STAFF_COOKIE,
  );
  await expectInvalidBodies(
    base,
    "POST",
    refundApprovePath(7),
    invalidDecisionBodies,
    TEST_STAFF_COOKIE,
  );
  await expectInvalidBodies(
    base,
    "POST",
    refundRejectPath(7),
    invalidDecisionBodies,
    TEST_STAFF_COOKIE,
  );
  await expectInvalidBodies(
    base,
    "POST",
    refundExecutePath(7),
    invalidExecuteBodies,
    TEST_STAFF_COOKIE,
  );
  await expectInvalidBodies(
    base,
    "POST",
    refundReconcilePath(7),
    invalidReconcileBodies,
    TEST_STAFF_COOKIE,
  );
});

test("cancellation and refund endpoints enforce permissions server-side before touching storage", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);
  await expectForbidden(
    base,
    "POST",
    itemCancellationPath(7, 3),
    ["events.manage"],
    validItemCancellationBody,
  );
  await expectForbidden(
    base,
    "POST",
    orderCancelPath(7),
    ["events.manage"],
    validOrderCancelBody,
  );
  await expectForbidden(base, "GET", refundsPath, ["sales.manage"]);
  await expectForbidden(base, "GET", refundDetailPath(7), ["events.manage"]);
  await expectForbidden(
    base,
    "POST",
    refundsPath,
    ["sales.manage", "refunds.approve"],
    validCreateRefundBody,
  );
  await expectForbidden(
    base,
    "POST",
    refundApprovePath(7),
    ["sales.manage", "refunds.request"],
    validDecisionBody,
  );
  await expectForbidden(
    base,
    "POST",
    refundRejectPath(7),
    ["sales.manage", "refunds.request"],
    validDecisionBody,
  );
  await expectForbidden(
    base,
    "POST",
    refundExecutePath(7),
    ["events.manage", "refunds.approve"],
    validExecuteBody,
  );
  await expectForbidden(
    base,
    "POST",
    refundReconcilePath(7),
    ["sales.manage", "refunds.request"],
    validReconcileSuccessBody,
  );
});

test("OpenAPI documents cancellation and refund endpoints, schemas, and error codes", async (context) => {
  const base = await serve(createApp(), context);
  const document = await fetchOpenApiDocument(base);

  const itemTemplate = "/api/v1/orders/{orderId}/items/{itemId}/cancellations";
  const itemOperation = openApiStaffOnlyOperations(document, itemTemplate, ["post"]).post;
  assert.ok(itemOperation);
  assert.match(itemOperation.description ?? "", /sales\.manage/);
  assertOperationResponses(
    itemOperation,
    ["200", "201", "400", "401", "403", "404", "409", "500"],
    `POST ${itemTemplate}`,
  );
  assert.deepEqual(openApiParameters(itemOperation), {
    itemId: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
    orderId: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
  });
  const itemRequest = itemOperation.requestBody?.content?.["application/json"]?.schema;
  assertStrictBodyProperties(itemOperation, ["quantity", "reason", "requestKey"]);
  assert.equal(itemRequest?.properties?.quantity.minimum, 1);
  assert.equal(itemRequest?.properties?.quantity.maximum, 65_535);
  assert.equal(itemRequest?.properties?.reason.minLength, 1);
  assert.equal(itemRequest?.properties?.reason.maxLength, 255);
  assert.equal(itemRequest?.properties?.requestKey.minLength, 1);
  assert.equal(itemRequest?.properties?.requestKey.maxLength, 128);
  assertOperationMentionsErrors(itemOperation, [
    "INVALID_INPUT",
    "SESSION_REQUIRED",
    "ORIGIN_REJECTED",
    "FORBIDDEN",
    "ORDER_NOT_FOUND",
    "ORDER_ITEM_NOT_FOUND",
    "ORDER_CANCELLED",
    "ITEM_CANCEL_EXCEEDS_REMAINING",
    "ITEM_CANCELLATION_REQUEST_CONFLICT",
    "REFUND_BALANCE_CHANGED",
  ]);
  for (const status of ["200", "201"]) {
    assertZodSchemaMatches(
      itemOperation.responses[status].content?.["application/json"]?.schema,
      itemCancellationOutput,
    );
  }

  const orderTemplate = "/api/v1/orders/{orderId}/cancel";
  const orderOperation = openApiStaffOnlyOperations(document, orderTemplate, ["post"]).post;
  assert.ok(orderOperation);
  assert.match(orderOperation.description ?? "", /sales\.manage/);
  assertOperationResponses(
    orderOperation,
    ["200", "400", "401", "403", "404", "409", "500"],
    `POST ${orderTemplate}`,
  );
  assert.deepEqual(openApiParameters(orderOperation), {
    orderId: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
  });
  const orderRequest = orderOperation.requestBody?.content?.["application/json"]?.schema;
  assertStrictBodyProperties(orderOperation, ["reason"]);
  assert.equal(orderRequest?.properties?.reason.minLength, 1);
  assert.equal(orderRequest?.properties?.reason.maxLength, 255);
  assertOperationMentionsErrors(orderOperation, [
    "INVALID_INPUT",
    "SESSION_REQUIRED",
    "ORIGIN_REJECTED",
    "FORBIDDEN",
    "ORDER_NOT_FOUND",
    "ORDER_CANCELLED",
    "ORDER_HAS_COLLECTIONS",
    "ORDER_NOT_OPEN",
  ]);
  assertZodSchemaMatches(
    orderOperation.responses["200"].content?.["application/json"]?.schema,
    orderCancellationOutput,
  );

  const listAndCreate = openApiStaffOnlyOperations(document, refundsPath, ["get", "post"]);
  assert.ok(listAndCreate.get);
  assert.match(listAndCreate.get.description ?? "", /refunds\.request/);
  assert.match(listAndCreate.get.description ?? "", /refunds\.approve/);
  assertOperationResponses(
    listAndCreate.get,
    ["200", "400", "401", "403", "500"],
    `GET ${refundsPath}`,
  );
  assert.deepEqual(
    sortedKeys(openApiParameters(listAndCreate.get)),
    ["allocationId", "orderId", "page", "pageSize", "sourceKind", "status"],
  );
  assertZodSchemaMatches(
    listAndCreate.get.responses["200"].content?.["application/json"]?.schema,
    refundRequestListOutput,
  );

  assert.ok(listAndCreate.post);
  assert.match(listAndCreate.post.description ?? "", /refunds\.request/);
  assertOperationResponses(
    listAndCreate.post,
    ["200", "201", "400", "401", "403", "404", "409", "500"],
    `POST ${refundsPath}`,
  );
  assertStrictBodyProperties(listAndCreate.post, [
    "allocationId",
    "amount",
    "reason",
    "requestKey",
    "returnedItems",
  ]);
  assertOperationMentionsErrors(listAndCreate.post, [
    "INVALID_INPUT",
    "SESSION_REQUIRED",
    "ORIGIN_REJECTED",
    "FORBIDDEN",
    "PAYMENT_ALLOCATION_NOT_FOUND",
    "TRANSACTION_NOT_CONFIRMED",
    "REFUND_EXCEEDS_BALANCE",
    "REFUND_REQUEST_CONFLICT",
  ]);
  for (const status of ["200", "201"]) {
    assertZodSchemaMatches(
      listAndCreate.post.responses[status].content?.["application/json"]?.schema,
      createRefundRequestOutput,
    );
  }

  const detailOp = openApiStaffOnlyOperations(document, "/api/v1/refunds/{id}", ["get"]).get;
  assert.ok(detailOp);
  assertOperationResponses(
    detailOp,
    ["200", "400", "401", "403", "404", "500"],
    "GET /api/v1/refunds/{id}",
  );
  assert.deepEqual(openApiParameters(detailOp), {
    id: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
  });
  assertZodSchemaMatches(
    detailOp.responses["200"].content?.["application/json"]?.schema,
    refundRequestDto,
  );

  for (const [template, errorCodes] of [
    [
      "/api/v1/refunds/{id}/approve",
      ["INVALID_INPUT", "SESSION_REQUIRED", "ORIGIN_REJECTED", "FORBIDDEN", "REFUND_REQUEST_NOT_FOUND", "REFUND_DECISION_FINAL", "TRANSACTION_NOT_CONFIRMED"],
    ],
    [
      "/api/v1/refunds/{id}/reject",
      ["INVALID_INPUT", "SESSION_REQUIRED", "ORIGIN_REJECTED", "FORBIDDEN", "REFUND_REQUEST_NOT_FOUND", "REFUND_DECISION_FINAL"],
    ],
  ] as const) {
    const decisionOp = openApiStaffOnlyOperations(document, template, ["post"]).post;
    assert.ok(decisionOp);
    assert.match(decisionOp.description ?? "", /refunds\.approve/);
    assertOperationResponses(
      decisionOp,
      ["200", "400", "401", "403", "404", "409", "500"],
      `POST ${template}`,
    );
    assertStrictBodyProperties(decisionOp, ["approvalBasis"]);
    assertOperationMentionsErrors(decisionOp, errorCodes);
    assertZodSchemaMatches(
      decisionOp.responses["200"].content?.["application/json"]?.schema,
      refundRequestDto,
    );
  }

  const executeTemplate = "/api/v1/refunds/{id}/execute";
  const executeOp = openApiStaffOnlyOperations(document, executeTemplate, ["post"]).post;
  assert.ok(executeOp);
  assert.match(executeOp.description ?? "", /sales\.manage/);
  assert.match(executeOp.description ?? "", /refunds\.request/);
  assertOperationResponses(
    executeOp,
    ["200", "201", "400", "401", "403", "404", "409", "500"],
    `POST ${executeTemplate}`,
  );
  assert.deepEqual(openApiParameters(executeOp), {
    id: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
  });
  assertStrictBodyProperties(executeOp, ["requestKey", "transferContent"]);
  assertOperationMentionsErrors(executeOp, [
    "INVALID_INPUT",
    "SESSION_REQUIRED",
    "ORIGIN_REJECTED",
    "FORBIDDEN",
    "REFUND_REQUEST_NOT_FOUND",
    "PAYMENT_ALLOCATION_NOT_FOUND",
    "SHIFT_NOT_OPEN",
    "REFUND_NOT_APPROVED",
    "TRANSACTION_NOT_CONFIRMED",
    "REFUND_EXCEEDS_BALANCE",
    "DUPLICATE_IDENTIFIER",
    "PAYMENT_NOT_RECONCILABLE",
  ]);
  for (const status of ["200", "201"]) {
    assertZodSchemaMatches(
      executeOp.responses[status].content?.["application/json"]?.schema,
      refundExecutionOutput,
    );
  }

  const reconcileTemplate = "/api/v1/refunds/{id}/reconcile";
  const reconcileOp = openApiStaffOnlyOperations(document, reconcileTemplate, ["post"]).post;
  assert.ok(reconcileOp);
  assert.match(reconcileOp.description ?? "", /refunds\.approve/);
  assertOperationResponses(
    reconcileOp,
    ["200", "400", "401", "403", "404", "409", "500"],
    `POST ${reconcileTemplate}`,
  );
  assert.deepEqual(openApiParameters(reconcileOp), {
    id: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
  });
  const reconcileVariants =
    reconcileOp.requestBody?.content?.["application/json"]?.schema?.oneOf ?? [];
  assert.equal(reconcileVariants.length, 2);
  assertOperationMentionsErrors(reconcileOp, [
    "INVALID_INPUT",
    "SESSION_REQUIRED",
    "ORIGIN_REJECTED",
    "FORBIDDEN",
    "REFUND_REQUEST_NOT_FOUND",
    "PAYMENT_TRANSACTION_NOT_FOUND",
    "PAYMENT_ALLOCATION_NOT_FOUND",
    "PAYMENT_NOT_RECONCILABLE",
    "DUPLICATE_IDENTIFIER",
    "REFUND_NOT_APPROVED",
    "REFUND_DECISION_FINAL",
    "SHIFT_NOT_OPEN",
  ]);
  assertZodSchemaMatches(
    reconcileOp.responses["200"].content?.["application/json"]?.schema,
    refundExecutionOutput,
  );
  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});
