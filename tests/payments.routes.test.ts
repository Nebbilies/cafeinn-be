import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { paymentSourcesOutput } from "../src/modules/payments/payments.schema.ts";
import { fakeAuthTx, staff } from "./support/auth-fixture.ts";
import {
  assertOperationResponses,
  assertZodSchemaMatches,
  expectInvalidIds,
  expectStaffSessionRequired,
  fetchOpenApiDocument,
  INVALID_RESOURCE_IDS,
  openApiStaffOnlyOperations,
  TEST_STAFF_COOKIE,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const paymentSourcesPath = (orderId: string | number) =>
  `/api/v1/orders/${orderId}/payment-sources`;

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
