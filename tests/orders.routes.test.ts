import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { ApiError } from "../src/common/api-error.ts";
import { authorize } from "../src/modules/auth/auth.service.ts";
import { ORDERS_MANAGE_PERMISSION } from "../src/modules/orders/orders.constants.ts";
import { orderRoutes } from "../src/modules/orders/orders.routes.ts";
import {
  expectForeignOriginRejected,
  expectInvalidBodies,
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

const validEntryBody = {
  serviceType: "DINE_IN",
  diningTableId: 1,
  lines: [{ menuItemId: 2, quantity: 1, notes: "less ice" }],
  requestId: "request-0001",
};

const validStudyRoomBody = {
  serviceType: "STUDY_ROOM",
  roomRentalId: 3,
  lines: [{ menuItemId: 2, quantity: 1 }],
};

const validTakeawayBody = {
  serviceType: "TAKEAWAY",
  lines: [{ menuItemId: 2, quantity: 1 }],
  requestId: "request-takeaway-0001",
};

const validAddItemsBody = {
  lines: [{ menuItemId: 2, quantity: 1, notes: "no sugar" }],
  requestId: "request-add-0001",
};

const validEditBody = { quantity: 1, requestId: "request-edit-0001" };

const itemsPath = (id: string | number) => `${ordersPath}/${id}/items`;
const itemPath = (id: string | number, itemId: string | number) =>
  `${itemsPath(id)}/${itemId}`;

const invalidAddItemsBodies = [
  {},
  { lines: [] },
  { requestId: "add-0001" },
  { lines: [], requestId: "add-0001" },
  { lines: "not-an-array", requestId: "add-0001" },
  { lines: [{ menuItemId: 2, quantity: 0 }], requestId: "add-0001" },
  { lines: [{ menuItemId: 2, quantity: 1.5 }], requestId: "add-0001" },
  { lines: [{ menuItemId: 2, quantity: 65_536 }], requestId: "add-0001" },
  { lines: [{ menuItemId: 2, quantity: -1 }], requestId: "add-0001" },
  { lines: [{ menuItemId: 0, quantity: 1 }], requestId: "add-0001" },
  { lines: [{ menuItemId: "2", quantity: 1 }], requestId: "add-0001" },
  { lines: [{ menuItemId: 2, quantity: 1, notes: "a".repeat(256) }], requestId: "add-0001" },
  { lines: [{ menuItemId: 2, quantity: 1, unexpected: true }], requestId: "add-0001" },
  { lines: [{ menuItemId: 2, quantity: 1 }] },
  { lines: [{ menuItemId: 2, quantity: 1 }], requestId: "" },
  { lines: [{ menuItemId: 2, quantity: 1 }], requestId: "a".repeat(129) },
  {
    lines: Array.from({ length: 101 }, () => ({ menuItemId: 2, quantity: 1 })),
    requestId: "add-too-many-lines",
  },
  { lines: [{ menuItemId: 2, quantity: 1 }], requestId: "add-0001", unexpected: true },
  "not-an-object",
];

const invalidEditBodies = [
  {},
  { requestId: "edit-0001" },
  { quantity: -1, requestId: "edit-0001" },
  { quantity: 1.5, requestId: "edit-0001" },
  { quantity: 65_536, requestId: "edit-0001" },
  { quantity: "1", requestId: "edit-0001" },
  { notes: "a".repeat(256), requestId: "edit-0001" },
  { notes: 5, requestId: "edit-0001" },
  { quantity: 1 },
  { quantity: 1, requestId: "" },
  { quantity: 1, requestId: "a".repeat(129) },
  { quantity: 1, requestId: "edit-0001", unexpected: true },
  { notes: null, requestId: "edit-0001", unexpected: true },
  "not-an-object",
];

const invalidEntryBodies = [
  {},
  // DINE_IN needs a positive table and no rental.
  { serviceType: "DINE_IN" },
  { serviceType: "DINE_IN", diningTableId: 0 },
  { serviceType: "DINE_IN", diningTableId: -1 },
  { serviceType: "DINE_IN", diningTableId: 1.5 },
  { serviceType: "DINE_IN", diningTableId: "1" },
  { serviceType: "DINE_IN", diningTableId: 2_147_483_648 },
  { serviceType: "DINE_IN", diningTableId: 1, roomRentalId: 2 },
  { serviceType: "DINE_IN", diningTableId: 1, unexpected: true },
  { serviceType: "DINE_IN", diningTableId: 1, lines: "not-an-array" },
  { serviceType: "DINE_IN", diningTableId: 1, lines: [{ menuItemId: 2, quantity: 0 }] },
  { serviceType: "DINE_IN", diningTableId: 1, lines: [{ menuItemId: 2, quantity: 1.5 }] },
  { serviceType: "DINE_IN", diningTableId: 1, lines: [{ menuItemId: 2, quantity: 65_536 }] },
  { serviceType: "DINE_IN", diningTableId: 1, lines: [{ menuItemId: 0, quantity: 1 }] },
  { serviceType: "DINE_IN", diningTableId: 1, lines: [{ menuItemId: 2, quantity: 1, notes: "a".repeat(256) }] },
  { serviceType: "DINE_IN", diningTableId: 1, lines: [{ menuItemId: 2, quantity: 1, unexpected: true }] },
  { serviceType: "DINE_IN", diningTableId: 1, requestId: "" },
  { serviceType: "DINE_IN", diningTableId: 1, requestId: "a".repeat(129) },
  {
    serviceType: "DINE_IN",
    diningTableId: 1,
    lines: Array.from({ length: 101 }, () => ({ menuItemId: 2, quantity: 1 })),
  },
  // STUDY_ROOM needs a positive rental and no table.
  { serviceType: "STUDY_ROOM" },
  { serviceType: "STUDY_ROOM", roomRentalId: 0 },
  { serviceType: "STUDY_ROOM", roomRentalId: -1 },
  { serviceType: "STUDY_ROOM", roomRentalId: 1.5 },
  { serviceType: "STUDY_ROOM", roomRentalId: "1" },
  { serviceType: "STUDY_ROOM", roomRentalId: 1, diningTableId: 2 },
  { serviceType: "STUDY_ROOM", roomRentalId: 1, unexpected: true },
  { serviceType: "STUDY_ROOM", roomRentalId: 1, requestId: "" },
  { serviceType: "STUDY_ROOM", roomRentalId: 1, lines: [{ menuItemId: 2, quantity: 0 }] },
  // TAKEAWAY needs a request key and neither context identifier.
  { serviceType: "TAKEAWAY" },
  { serviceType: "TAKEAWAY", requestId: "" },
  { serviceType: "TAKEAWAY", requestId: "a".repeat(129) },
  { serviceType: "TAKEAWAY", requestId: "takeaway-0001", diningTableId: 1 },
  { serviceType: "TAKEAWAY", requestId: "takeaway-0001", roomRentalId: 1 },
  { serviceType: "TAKEAWAY", requestId: "takeaway-0001", unexpected: true },
  { serviceType: "TAKEAWAY", requestId: "takeaway-0001", lines: [{ menuItemId: 2, quantity: 0 }] },
  "not-an-object",
];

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
    ["POST", ordersPath, validEntryBody],
    ["POST", ordersPath, validStudyRoomBody],
    ["POST", ordersPath, validTakeawayBody],
    ["POST", itemsPath(42), validAddItemsBody],
    ["PATCH", itemPath(42, 7), validEditBody],
  ]);
});

test("order entry rejects foreign origins before authentication and validation", async (context) => {
  const base = await serve(createApp(), context);
  await expectForeignOriginRejected(base, [
    ["POST", ordersPath],
    ["POST", itemsPath(42)],
    ["PATCH", itemPath(42, 7)],
  ]);
});

test("order entry validates the service context, lines, notes, and request key", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(
    base,
    "POST",
    ordersPath,
    invalidEntryBodies,
    cookie,
  );
});

test("add-on rounds require a non-empty lines array and a request key", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(
    base,
    "POST",
    itemsPath(42),
    invalidAddItemsBodies,
    cookie,
  );
});

test("line edits require a request key and at least one editable field", async (context) => {
  const base = await serve(createApp(), context);
  await expectInvalidBodies(
    base,
    "PATCH",
    itemPath(42, 7),
    invalidEditBodies,
    cookie,
  );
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
    [
      { path: (id: string) => `${ordersPath}/${id}` },
      { path: itemsPath, method: "POST", body: validAddItemsBody },
      { path: (id: string) => itemPath(id, 7), method: "PATCH", body: validEditBody },
      { path: (id: string) => itemPath(42, id), method: "PATCH", body: validEditBody },
    ],
    { cookie },
  );
});

test("the literal open path is registered before the order identifier route", () => {
  const router = orderRoutes as unknown as {
    stack: { route?: { path?: string } }[];
  };
  const paths = router.stack.flatMap((layer) => layer.route?.path ?? []);
  const openIndex = paths.indexOf("/open");
  const detailIndex = paths.indexOf("/:id");
  assert.ok(openIndex >= 0, "the open route must be registered");
  assert.ok(detailIndex >= 0, "the order detail route must be registered");
  assert.ok(
    openIndex < detailIndex,
    "the open handler must be registered before the identifier route",
  );
});

test("OpenAPI documents order reads, every entry variant, add-ons, and line edits", async (context) => {
  const base = await serve(createApp(), context);
  const document = await (await fetch(`${base}/api-docs.json`)).json();

  const entry = openApiStaffOnlyOperations(document, ordersPath, ["post"]).post;
  assert.equal(entry.requestBody.required, true);
  const request = entry.requestBody.content["application/json"].schema;
  assert.equal(request.oneOf.length, 3);
  const [dineIn, studyRoom, takeaway] = request.oneOf;
  assert.deepEqual(dineIn.required, ["serviceType", "diningTableId"]);
  assert.deepEqual(dineIn.properties.serviceType.enum, ["DINE_IN"]);
  assert.equal(dineIn.properties.diningTableId.minimum, 0);
  assert.equal(dineIn.properties.diningTableId.exclusiveMinimum, true);
  assert.equal(dineIn.properties.diningTableId.maximum, 2_147_483_647);
  assert.equal(dineIn.properties.roomRentalId, undefined);
  assert.deepEqual(dineIn.properties.lines.items.required, ["menuItemId", "quantity"]);
  assert.equal(dineIn.properties.lines.items.properties.quantity.minimum, 1);
  assert.equal(dineIn.properties.lines.items.properties.quantity.maximum, 65_535);
  assert.equal(dineIn.properties.lines.items.properties.notes.maxLength, 255);
  assert.equal(dineIn.properties.requestId.maxLength, 128);

  assert.deepEqual(studyRoom.required, ["serviceType", "roomRentalId"]);
  assert.deepEqual(studyRoom.properties.serviceType.enum, ["STUDY_ROOM"]);
  assert.equal(studyRoom.properties.roomRentalId.minimum, 0);
  assert.equal(studyRoom.properties.roomRentalId.exclusiveMinimum, true);
  assert.equal(studyRoom.properties.roomRentalId.maximum, 2_147_483_647);
  assert.equal(studyRoom.properties.diningTableId, undefined);
  assert.equal(studyRoom.additionalProperties, false);
  assert.deepEqual(studyRoom.properties.lines.items.required, ["menuItemId", "quantity"]);
  assert.equal(studyRoom.properties.requestId.maxLength, 128);

  assert.deepEqual(takeaway.required, ["serviceType", "requestId"]);
  assert.deepEqual(takeaway.properties.serviceType.enum, ["TAKEAWAY"]);
  assert.equal(takeaway.properties.diningTableId, undefined);
  assert.equal(takeaway.properties.roomRentalId, undefined);
  assert.equal(takeaway.additionalProperties, false);
  assert.equal(takeaway.properties.requestId.minLength, 1);
  assert.equal(takeaway.properties.requestId.maxLength, 128);

  for (const status of [200, 201, 400, 401, 403, 404, 409, 422, 500]) {
    assert.ok(entry.responses[status], String(status));
  }
  for (const status of [200, 201]) {
    const body = entry.responses[status].content["application/json"].schema;
    assert.deepEqual(sortedKeys(body.properties), ["created", "order"]);
    assert.deepEqual(body.required, ["order", "created"]);
  }
  assert.match(entry.responses["400"].description, /INVALID_INPUT/);
  assert.match(entry.responses["404"].description, /TABLE_NOT_FOUND/);
  assert.match(entry.responses["404"].description, /RENTAL_NOT_FOUND/);
  assert.match(entry.responses["409"].description, /ORDER_REQUEST_CONFLICT/);
  assert.match(entry.responses["409"].description, /RENTAL_NOT_IN_USE/);
  assert.match(entry.responses["422"].description, /AREA_UNAVAILABLE/);
  assert.match(entry.responses["403"].description, /ORIGIN_REJECTED/);
  assert.match(entry.responses["403"].description, new RegExp(ORDERS_MANAGE_PERMISSION));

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

  const items = openApiStaffOnlyOperations(document, `${ordersPath}/{id}/items`, [
    "post",
  ]).post;
  assert.deepEqual(openApiParameters(items), {
    id: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
  });
  assert.equal(items.requestBody.required, true);
  const addRequest = items.requestBody.content["application/json"].schema;
  assert.deepEqual(sortedKeys(addRequest.properties), ["lines", "requestId"]);
  assert.deepEqual(addRequest.required, ["lines", "requestId"]);
  assert.equal(addRequest.additionalProperties, false);
  assert.equal(addRequest.properties.lines.minItems, 1);
  assert.deepEqual(addRequest.properties.lines.items.required, [
    "menuItemId",
    "quantity",
  ]);
  assert.equal(addRequest.properties.lines.items.properties.quantity.minimum, 1);
  assert.equal(
    addRequest.properties.lines.items.properties.quantity.maximum,
    65_535,
  );
  assert.equal(addRequest.properties.lines.items.properties.notes.maxLength, 255);
  assert.equal(addRequest.properties.requestId.minLength, 1);
  assert.equal(addRequest.properties.requestId.maxLength, 128);
  for (const status of [200, 201, 400, 401, 403, 404, 409, 500]) {
    assert.ok(items.responses[status], String(status));
  }
  for (const status of [200, 201]) {
    const addBody = items.responses[status].content["application/json"].schema;
    assert.deepEqual(sortedKeys(addBody.properties), ["order"]);
    assert.deepEqual(addBody.required, ["order"]);
  }
  assert.match(items.responses["400"].description, /INVALID_INPUT/);
  assert.match(items.responses["403"].description, /ORIGIN_REJECTED/);
  assert.match(items.responses["403"].description, new RegExp(ORDERS_MANAGE_PERMISSION));
  assert.match(items.responses["404"].description, /ORDER_NOT_FOUND/);
  for (const code of [
    "ORDER_ALREADY_PAID",
    "ORDER_NOT_OPEN",
    "SHIFT_NOT_OPEN",
    "MENU_ITEM_UNAVAILABLE",
    "ORDER_REQUEST_CONFLICT",
  ]) {
    assert.match(items.responses["409"].description, new RegExp(code), code);
  }
  assert.match(items.responses["409"].description, /POST \/api\/v1\/orders/);

  const edit = openApiStaffOnlyOperations(
    document,
    `${ordersPath}/{id}/items/{itemId}`,
    ["patch"],
  ).patch;
  assert.deepEqual(openApiParameters(edit), {
    id: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
    itemId: { type: "integer", minimum: 1, maximum: 2_147_483_647 },
  });
  assert.equal(edit.requestBody.required, true);
  const editRequest = edit.requestBody.content["application/json"].schema;
  assert.deepEqual(sortedKeys(editRequest.properties), [
    "notes",
    "quantity",
    "requestId",
  ]);
  assert.deepEqual(editRequest.required, ["requestId"]);
  assert.equal(editRequest.additionalProperties, false);
  assert.equal(editRequest.properties.quantity.minimum, 0);
  assert.equal(editRequest.properties.quantity.maximum, 65_535);
  assert.equal(editRequest.properties.notes.maxLength, 255);
  assert.equal(editRequest.properties.notes.nullable, true);
  assert.equal(editRequest.properties.requestId.minLength, 1);
  assert.equal(editRequest.properties.requestId.maxLength, 128);
  for (const status of [200, 400, 401, 403, 404, 409, 500]) {
    assert.ok(edit.responses[status], String(status));
  }
  const editBody = edit.responses["200"].content["application/json"].schema;
  assert.deepEqual(sortedKeys(editBody.properties), ["order"]);
  assert.deepEqual(editBody.required, ["order"]);
  assert.match(edit.responses["400"].description, /INVALID_INPUT/);
  assert.match(edit.responses["403"].description, /ORIGIN_REJECTED/);
  assert.match(
    edit.responses["403"].description,
    new RegExp(ORDERS_MANAGE_PERMISSION),
  );
  assert.match(edit.responses["404"].description, /ORDER_NOT_FOUND/);
  assert.match(edit.responses["404"].description, /ORDER_ITEM_NOT_FOUND/);
  for (const code of [
    "ORDER_CHANGE_NOT_ALLOWED",
    "SHIFT_NOT_OPEN",
    "ORDER_REQUEST_CONFLICT",
  ]) {
    assert.match(edit.responses["409"].description, new RegExp(code), code);
  }
  assert.match(
    edit.responses["409"].description,
    /preparedQuantity \+ cancelledQuantity/,
  );

  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});
