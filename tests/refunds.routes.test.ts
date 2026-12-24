import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import {
  itemCancellationOutput,
  orderCancellationOutput,
} from "../src/modules/refunds/refunds.schema.ts";
import { fakeAuthTx, staff } from "./support/auth-fixture.ts";
import {
  assertOperationResponses,
  assertZodSchemaMatches,
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectInvalidIds,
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
const itemCancellationPath = (orderId: string | number, itemId: string | number) =>
  `${ordersPath}/${orderId}/items/${itemId}/cancellations`;
const orderCancelPath = (orderId: string | number) => `${ordersPath}/${orderId}/cancel`;

const validItemCancellationBody = {
  quantity: 1,
  reason: "Guest changed their mind",
  requestKey: "cancel-request-0001",
};
const validOrderCancelBody = { reason: "Guest left before service" };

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

function stubDeniedCancellationDb() {
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const auth = fakeAuthTx(staff(["events.manage"]));
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (work: (transactionClient: typeof auth.tx) => Promise<unknown>) =>
      work(auth.tx),
  });
  return auth;
}

test("cancellation endpoints require a staff session and reject foreign origins", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ["POST", itemCancellationPath(7, 3), validItemCancellationBody],
    ["POST", orderCancelPath(7), validOrderCancelBody],
  ]);
  await expectForeignOriginRejected(base, [
    ["POST", itemCancellationPath(7, 3)],
    ["POST", orderCancelPath(7)],
  ]);
});

test("cancellation endpoints validate identifiers, quantities, reasons, and request keys", async (context) => {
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
    ],
    { cookie: TEST_STAFF_COOKIE },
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
});

test("cancellation endpoints require sales.manage before touching storage", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);
  const headers = {
    cookie: TEST_STAFF_COOKIE,
    "content-type": "application/json",
  };

  const itemAuth = stubDeniedCancellationDb();
  const deniedItem = await fetch(base + itemCancellationPath(7, 3), {
    method: "POST",
    headers,
    body: JSON.stringify(validItemCancellationBody),
  });
  assert.equal(deniedItem.status, 403);
  assert.equal((await deniedItem.json()).error.code, "FORBIDDEN");
  assert.deepEqual(itemAuth.refreshes, []);

  const orderAuth = stubDeniedCancellationDb();
  const deniedOrder = await fetch(base + orderCancelPath(7), {
    method: "POST",
    headers,
    body: JSON.stringify(validOrderCancelBody),
  });
  assert.equal(deniedOrder.status, 403);
  assert.equal((await deniedOrder.json()).error.code, "FORBIDDEN");
  assert.deepEqual(orderAuth.refreshes, []);
});

test("OpenAPI documents item and order cancellation endpoints and schemas", async (context) => {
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
  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});
