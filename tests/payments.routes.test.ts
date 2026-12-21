import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { MAX_UNSIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import {
  cashCollectionOutput,
  paymentSourcesOutput,
} from "../src/modules/payments/payments.schema.ts";
import { cashCollectionFingerprint } from "../src/modules/payments/payments.service.ts";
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
  openApiStaffOnlyOperations,
  sortedKeys,
  TEST_STAFF_COOKIE,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const paymentSourcesPath = (orderId: string | number) =>
  `/api/v1/orders/${orderId}/payment-sources`;
const cashCollectionPath = (orderId: string | number) =>
  `/api/v1/orders/${orderId}/payments/cash`;

const validCashBody = {
  requestKey: "cash-request-0001",
  amount: 50_000,
  cashTendered: 100_000,
  allocations: [{ orderId: 7, amount: 50_000 }],
};

function stubPaymentReadDb(
  permissions: string[],
  orderRow: {
    id: number;
    serviceType: "DINE_IN" | "STUDY_ROOM" | "TAKEAWAY";
    status: "OPEN" | "PAID" | "CANCELLED";
    orderItems: { quantity: number; cancelledQuantity: number; unitPrice: number }[];
    eventSurcharges: { id: number; checkInId: number; unitPrice: number; amount: number }[];
    roomRentals: {
      id: number;
      roomId: number;
      checkedInAt: Date;
      checkedOutAt: Date | null;
      amount: number | null;
    }[];
  } | null,
  allocations: {
    amount: number;
    orderId: number | null;
    eventSurchargeId: number | null;
    roomRentalId: number | null;
    refundRequests: { amount: number }[];
  }[] = [],
) {
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const auth = fakeAuthTx(staff(permissions)).tx;
  const tx = {
    ...auth,
    order: {
      findUnique: async () => orderRow,
    },
    paymentAllocation: {
      findMany: async () => allocations,
    },
  };
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (work: (transactionClient: typeof tx) => Promise<unknown>) => work(tx),
  });
}

test("payment sources endpoint requires a staff session and rejects malformed order IDs", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [["GET", paymentSourcesPath(1)]]);
  await expectInvalidIds(
    base,
    [...INVALID_RESOURCE_IDS, "01"],
    [{ path: paymentSourcesPath }],
    { cookie: TEST_STAFF_COOKIE },
  );
});

test("payment sources endpoint enforces sales.manage, returns 404 when missing, and returns the breakdown", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);
  const headers = { cookie: TEST_STAFF_COOKIE };

  stubPaymentReadDb(["events.manage"], null);
  const denied = await fetch(base + paymentSourcesPath(1), { headers });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, "FORBIDDEN");

  stubPaymentReadDb(["sales.manage"], null);
  const missing = await fetch(base + paymentSourcesPath(999), { headers });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, "ORDER_NOT_FOUND");

  stubPaymentReadDb(
    ["sales.manage"],
    {
      id: 7,
      serviceType: "DINE_IN",
      status: "OPEN",
      orderItems: [{ quantity: 2, cancelledQuantity: 0, unitPrice: 25_000 }],
      eventSurcharges: [{ id: 11, checkInId: 21, unitPrice: 20_000, amount: 20_000 }],
      roomRentals: [],
    },
    [
      {
        amount: 30_000,
        orderId: 7,
        eventSurchargeId: null,
        roomRentalId: null,
        refundRequests: [{ amount: 10_000 }],
      },
    ],
  );
  const response = await fetch(base + paymentSourcesPath(7), { headers });
  assert.equal(response.status, 200);
  const body = paymentSourcesOutput.parse(await response.json());
  assert.equal(body.orderCode, "DH007");
  assert.equal(body.totalAmount, 70_000);
  assert.equal(body.collectedAmount, 30_000);
  assert.equal(body.refundedAmount, 10_000);
  assert.equal(body.dueAmount, 40_000);
  assert.equal(body.sources.items.dueAmount, 20_000);
  assert.equal(body.sources.eventSurcharges[0].dueAmount, 20_000);
});

test("OpenAPI documents the payment sources endpoint and its response schema", async (context) => {
  const base = await serve(createApp(), context);
  const document = await fetchOpenApiDocument(base);
  const routePath = "/api/v1/orders/{orderId}/payment-sources";
  const operation = openApiStaffOnlyOperations(document, routePath, ["get"]).get;
  assert.ok(operation);
  assert.match(operation.description ?? "", /sales\.manage/);
  assertOperationResponses(
    operation,
    ["200", "400", "401", "403", "404", "500"],
    `GET ${routePath}`,
  );
  assert.match(operation.responses["404"].description ?? "", /ORDER_NOT_FOUND/);
  assertZodSchemaMatches(
    operation.responses["200"].content?.["application/json"]?.schema,
    paymentSourcesOutput,
  );
  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});

type CashRowStub = {
  id: number;
  receivedInShiftId: number | null;
  kind: "COLLECTION" | "REFUND";
  method: "CASH" | "BANK_TRANSFER";
  amount: number;
  status: "PENDING" | "SUCCEEDED" | "RECONCILIATION_REQUIRED";
  cashTendered: number | null;
  requestKey: string | null;
  requestFingerprint: string | null;
  targetOrderId: number | null;
  createdAt: Date;
  paymentAllocations: {
    id: number;
    amount: number;
    orderId: number | null;
    eventSurchargeId: number | null;
    roomRentalId: number | null;
  }[];
};

function stubCashDb(
  permissions: string[],
  options: {
    existing?: CashRowStub | null;
    orderStatus?: "OPEN" | "PAID" | "CANCELLED";
  } = {},
) {
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const auth = fakeAuthTx(staff(permissions)).tx;
  const state = { creates: 0 };
  const existing = options.existing ?? null;
  const tx = {
    ...auth,
    paymentTransaction: {
      findUnique: async () => existing,
      create: async () => {
        state.creates += 1;
        throw new Error("unexpected write during replay");
      },
    },
    order: {
      findUnique: async () => ({
        id: 7,
        serviceType: "DINE_IN",
        status: options.orderStatus ?? (existing === null ? "OPEN" : "PAID"),
        orderItems: [{ quantity: 2, cancelledQuantity: 0, unitPrice: 25_000 }],
        eventSurcharges: [],
        roomRentals: [],
      }),
    },
    paymentAllocation: {
      findMany: async () =>
        existing?.paymentAllocations.map((allocation) => ({
          amount: allocation.amount,
          orderId: allocation.orderId,
          eventSurchargeId: allocation.eventSurchargeId,
          roomRentalId: allocation.roomRentalId,
          refundRequests: [],
        })) ?? [],
    },
  };
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (work: (transactionClient: typeof tx) => Promise<unknown>) =>
      work(tx),
  });
  return state;
}

function existingCashRow(overrides: Partial<CashRowStub> = {}): CashRowStub {
  const amount = overrides.amount ?? 50_000;
  const cashTendered = overrides.cashTendered ?? 100_000;
  const allocations = overrides.paymentAllocations ?? [
    { id: 1, amount, orderId: 7, eventSurchargeId: null, roomRentalId: null },
  ];
  return {
    id: 91,
    receivedInShiftId: 3,
    kind: "COLLECTION",
    method: "CASH",
    amount,
    status: "SUCCEEDED",
    cashTendered,
    requestKey: "cash-request-0001",
    requestFingerprint: cashCollectionFingerprint(7, {
      requestKey: "cash-request-0001",
      amount,
      cashTendered,
      allocations: [{ orderId: 7, amount }],
    }),
    targetOrderId: 7,
    createdAt: new Date("2026-12-21T03:00:00.000Z"),
    paymentAllocations: allocations,
    ...overrides,
  };
}

const invalidCashBodies = [
  {},
  { ...validCashBody, requestKey: "" },
  { ...validCashBody, requestKey: " cash-request-0001" },
  { ...validCashBody, requestKey: "a".repeat(129) },
  { ...validCashBody, amount: 0 },
  { ...validCashBody, amount: -1 },
  { ...validCashBody, amount: 1.5 },
  { ...validCashBody, amount: "50000" },
  { ...validCashBody, amount: MAX_UNSIGNED_INT + 1 },
  { ...validCashBody, cashTendered: 0 },
  { ...validCashBody, cashTendered: -1 },
  { ...validCashBody, cashTendered: 1.5 },
  { ...validCashBody, cashTendered: "100000" },
  { ...validCashBody, cashTendered: MAX_UNSIGNED_INT + 1 },
  { ...validCashBody, unexpected: true },
  { ...validCashBody, allocations: [] },
  { ...validCashBody, allocations: [{ amount: 50_000 }] },
  {
    ...validCashBody,
    allocations: [{ orderId: 7, eventSurchargeId: 3, amount: 50_000 }],
  },
  {
    ...validCashBody,
    allocations: [{ orderId: 7, roomRentalId: 3, amount: 50_000 }],
  },
  { ...validCashBody, allocations: [{ orderId: 0, amount: 50_000 }] },
  { ...validCashBody, allocations: [{ orderId: 7, amount: 0 }] },
  { ...validCashBody, allocations: [{ orderId: 7, amount: 1.5 }] },
  { ...validCashBody, allocations: [{ orderId: 7, amount: 40_000 }] },
  {
    ...validCashBody,
    allocations: [
      { orderId: 7, amount: 20_000 },
      { orderId: 7, amount: 20_000 },
    ],
  },
  { ...validCashBody, allocations: [{ orderId: 7, amount: 50_000, extra: 1 }] },
  "not-an-object",
];

test("cash collection requires a staff session, trusted origin, valid IDs, and valid body before storage", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, [
    ["POST", cashCollectionPath(7), validCashBody],
  ]);
  await expectForeignOriginRejected(base, [["POST", cashCollectionPath(7)]]);
  await expectInvalidIds(
    base,
    [...INVALID_RESOURCE_IDS, "01"],
    [{ path: cashCollectionPath, method: "POST", body: validCashBody }],
    { cookie: TEST_STAFF_COOKIE },
  );
  await expectInvalidBodies(
    base,
    "POST",
    cashCollectionPath(7),
    invalidCashBodies,
    TEST_STAFF_COOKIE,
  );
});

test("cash collection rejects cash tendered below the collection amount with CASH_INSUFFICIENT", async (context) => {
  const base = await serve(createApp(), context);
  const response = await fetch(base + cashCollectionPath(7), {
    method: "POST",
    headers: {
      cookie: TEST_STAFF_COOKIE,
      "content-type": "application/json",
    },
    body: JSON.stringify({ ...validCashBody, cashTendered: 49_999 }),
  });
  assert.equal(response.status, 400);
  assert.equal((await response.json()).error.code, "CASH_INSUFFICIENT");
});

test("cash collection enforces sales.manage before touching the ledger", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);
  stubCashDb(["events.manage"]);
  const response = await fetch(base + cashCollectionPath(7), {
    method: "POST",
    headers: {
      cookie: TEST_STAFF_COOKIE,
      "content-type": "application/json",
    },
    body: JSON.stringify(validCashBody),
  });
  assert.equal(response.status, 403);
  assert.equal((await response.json()).error.code, "FORBIDDEN");
});

test("cash collection replay returns the committed result without writing and conflicts on fingerprint mismatch", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);

  const replayState = stubCashDb(["sales.manage"], { existing: existingCashRow() });
  const replay = await fetch(base + cashCollectionPath(7), {
    method: "POST",
    headers: {
      cookie: TEST_STAFF_COOKIE,
      "content-type": "application/json",
    },
    body: JSON.stringify(validCashBody),
  });
  assert.equal(replay.status, 200);
  const body = cashCollectionOutput.parse(await replay.json());
  assert.equal(body.replayed, true);
  assert.equal(body.transactionId, 91);
  assert.equal(body.change, 50_000);
  assert.equal(body.order.status, "PAID");
  assert.equal(replayState.creates, 0);

  const conflictState = stubCashDb(["sales.manage"], {
    existing: existingCashRow({ requestFingerprint: "0".repeat(64) }),
  });
  const conflict = await fetch(base + cashCollectionPath(7), {
    method: "POST",
    headers: {
      cookie: TEST_STAFF_COOKIE,
      "content-type": "application/json",
    },
    body: JSON.stringify(validCashBody),
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "PAYMENT_REQUEST_CONFLICT");
  assert.equal(conflictState.creates, 0);
});

test("OpenAPI documents the cash collection endpoint and its response schema", async (context) => {
  const base = await serve(createApp(), context);
  const document = await fetchOpenApiDocument(base);
  const routePath = "/api/v1/orders/{orderId}/payments/cash";
  const operation = openApiStaffOnlyOperations(document, routePath, ["post"]).post;
  assert.ok(operation);
  assert.match(operation.description ?? "", /sales\.manage/);
  assertOperationResponses(
    operation,
    ["200", "201", "400", "401", "403", "404", "409", "500"],
    `POST ${routePath}`,
  );
  for (const code of ["INVALID_INPUT", "CASH_INSUFFICIENT"]) {
    assert.match(operation.responses["400"].description ?? "", new RegExp(code));
  }
  assert.match(operation.responses["401"].description ?? "", /SESSION_REQUIRED/);
  assert.match(operation.responses["403"].description ?? "", /ORIGIN_REJECTED/);
  assert.match(operation.responses["403"].description ?? "", /FORBIDDEN/);
  assert.match(operation.responses["404"].description ?? "", /ORDER_NOT_FOUND/);
  for (const code of [
    "SHIFT_NOT_OPEN",
    "ORDER_CANCELLED",
    "ORDER_ALREADY_PAID",
    "PAYMENT_EXCEEDS_DUE",
    "PAYMENT_REQUEST_CONFLICT",
  ]) {
    assert.match(operation.responses["409"].description ?? "", new RegExp(code), code);
  }
  const responseSchema =
    operation.responses["201"].content?.["application/json"]?.schema;
  assertZodSchemaMatches(responseSchema, cashCollectionOutput);
  assert.deepEqual(
    sortedKeys(
      operation.requestBody?.content?.["application/json"]?.schema?.properties ?? {},
    ),
    ["allocations", "amount", "cashTendered", "requestKey"],
  );
  assert.equal(
    operation.requestBody?.content?.["application/json"]?.schema?.additionalProperties,
    false,
  );
  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});
