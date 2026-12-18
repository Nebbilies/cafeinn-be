import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { ApiError } from "../src/common/api-error.ts";
import { authorize } from "../src/modules/auth/auth.service.ts";
import { ORDERS_MANAGE_PERMISSION } from "../src/modules/orders/orders.constants.ts";
import {
  expectInvalidIds,
  expectInvalidQueries,
  expectStaffSessionRequired,
  openApiParameters,
  openApiStaffOnlyOperations,
  sortedKeys,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";
import { fakeAuthTx, staff } from "./support/auth-fixture.ts";

const ordersPath = "/api/v1/orders";
const openPath = `${ordersPath}/open`;
const cookie = "cafeinn_session=" + "c".repeat(64);

const invalidContextQueries = [
  "",
  "tableId=",
  "rentalId=",
  "tableId=1&rentalId=2",
  "tableId=0",
  "rentalId=-1",
  "tableId=1.5",
  "rentalId=abc",
  "tableId=2147483648",
  "tableId=1&unexpected=2",
  "unexpected=1",
  "tableId=1&tableId=2",
];

const orderDtoFields = [
  "id",
  "code",
  "serviceType",
  "status",
  "diningTableId",
  "roomRentalId",
  "createdInShiftId",
  "createdAt",
  "updatedAt",
  "itemsAmount",
  "surchargeAmount",
  "roomCharge",
  "totalAmount",
  "paidAmount",
  "dueAmount",
  "surcharges",
  "roomCharges",
  "items",
];

const orderLineFields = [
  "id",
  "menuItemId",
  "menuItemName",
  "quantity",
  "preparedQuantity",
  "cancelledQuantity",
  "remainingQuantity",
  "status",
  "unitPrice",
  "lineTotal",
  "notes",
  "createdAt",
];

test("order reads require a staff session and are never cached", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ["GET", openPath],
    ["GET", `${ordersPath}/42`],
  ]);
});

test("order reads require the sales.manage grant", async () => {
  const denied = fakeAuthTx(staff(["reports.read"]));
  await assert.rejects(
    () => authorize(denied.tx, "a".repeat(64), ORDERS_MANAGE_PERMISSION),
    (error: unknown) =>
      error instanceof ApiError && error.status === 403 && error.code === "FORBIDDEN",
  );
  assert.deepEqual(denied.refreshes, [], "a denied read grants no session refresh");
});

test("open order lookup accepts exactly one positive context identifier", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidQueries(base, openPath, invalidContextQueries, cookie);
  const invalid = await fetch(`${base}${openPath}`, { headers: { cookie } });
  assert.equal(invalid.headers.get("cache-control"), "private, no-store");
});

test("order detail refuses malformed identifiers before storage access", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidIds(
    base,
    ["0", "-1", "1.5", "abc", "01", "2147483648"],
    [{ path: (id: string) => `${ordersPath}/${id}` }],
    { cookie },
  );
});

test("the literal open path is registered before the order identifier route", async (context) => {
  const base = await serve(createApp(), context);
  const response = await fetch(`${base}${openPath}?tableId=1`, {
    headers: { cookie },
  });
  const { error } = await response.json();
  assert.ok(
    response.status === 401 || response.status === 500,
    `the open handler must own the literal path, got ${response.status}`,
  );
  assert.notEqual(error.code, "INVALID_INPUT");
});

test("OpenAPI documents both order read endpoints", async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();

  const open = openApiStaffOnlyOperations(document, openPath, ["get"]).get;
  const parameters = openApiParameters(open);
  assert.deepEqual(sortedKeys(parameters), ["rentalId", "tableId"]);
  for (const schema of Object.values(parameters)) {
    assert.equal(schema.type, "integer");
    assert.equal(schema.minimum, 1);
    assert.equal(schema.maximum, 2_147_483_647);
  }
  const openBody = open.responses["200"].content["application/json"].schema;
  assert.deepEqual(openBody.required, ["order"]);
  for (const status of [400, 401, 403, 500]) {
    assert.ok(open.responses[status], String(status));
  }
  assert.match(open.responses["400"].description, /INVALID_INPUT/);
  assert.match(open.responses["403"].description, /FORBIDDEN/);

  const detail = openApiStaffOnlyOperations(document, `${ordersPath}/{id}`, ["get"]).get;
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
  assert.match(detail.responses["404"].description, /ORDER_NOT_FOUND/);
  assert.match(detail.responses["403"].description, new RegExp(ORDERS_MANAGE_PERMISSION));

  const body = detail.responses["200"].content["application/json"].schema;
  const required = new Set<string>(body.required);
  for (const field of orderDtoFields) assert.ok(required.has(field), field);
  const line = body.properties.items.items;
  const lineRequired = new Set<string>(line.required);
  for (const field of orderLineFields) assert.ok(lineRequired.has(field), field);
  assert.deepEqual(line.properties.status.enum, ["PENDING", "PREPARED", "CANCELLED"]);

  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});
