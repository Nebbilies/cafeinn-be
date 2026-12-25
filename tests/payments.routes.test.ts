import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { MAX_UNSIGNED_INT } from "../src/common/constants/database-limits.constants.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import {
  bankTransferReturnOutput,
  cashCollectionOutput,
  paymentSourcesWithActivityOutput,
  qrIntentOutput,
  reconciliationListOutput,
  reconciliationResolutionOutput,
} from "../src/modules/payments/payments.schema.ts";
import {
  cashCollectionFingerprint,
  qrIntentFingerprint,
} from "../src/modules/payments/payments.service.ts";
import { buildVietQrPayload } from "../src/modules/payments/vietqr.ts";
import { fakeAuthTx, staff } from "./support/auth-fixture.ts";
import {
  assertOperationResponses,
  assertZodSchemaMatches,
  expectInvalidIds,
  expectInvalidQueries,
  expectStaffSessionRequired,
  expectStaffWriteBoundaries,
  fetchOpenApiDocument,
  INVALID_RESOURCE_IDS,
  openApiStaffOnlyOperations,
  sortedKeys,
  TEST_STAFF_COOKIE,
  type OpenApiOperation,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";
import {
  postSignedWebhook,
  TEST_WEBHOOK_SECRET,
  type SePayTestPayload,
} from "./support/payment-webhook-fixture.ts";

const paymentSourcesPath = (orderId: string | number) =>
  `/api/v1/orders/${orderId}/payment-sources`;
const cashCollectionPath = (orderId: string | number) =>
  `/api/v1/orders/${orderId}/payments/cash`;
const qrIntentPath = (orderId: string | number) =>
  `/api/v1/orders/${orderId}/payments/qr-intents`;
const reconciliationListPath = "/api/v1/payments/reconciliation";
const reconcilePath = (transactionId: string | number) =>
  `/api/v1/payments/${transactionId}/reconcile`;

const qrPaymentConfig = {
  vietQrBankBin: "970422",
  vietQrAccountNumber: "0123456789",
  qrTtlSeconds: 600,
};

const validQrIntentBody = {
  requestKey: "qr-request-0001",
  amount: 50_000,
};

const PAYMENT_CONFLICT_CODES = [
  "SHIFT_NOT_OPEN",
  "ORDER_CANCELLED",
  "ORDER_ALREADY_PAID",
  "PAYMENT_EXCEEDS_DUE",
  "PAYMENT_REQUEST_CONFLICT",
] as const;

function paymentPostOpenApiOperation(
  document: Awaited<ReturnType<typeof fetchOpenApiDocument>>,
  routePath: string,
): OpenApiOperation {
  const operation = openApiStaffOnlyOperations(document, routePath, ["post"]).post;
  assert.ok(operation);
  assert.match(operation.description ?? "", /sales\.manage/);
  return operation;
}

function assertCommonPaymentResponses(operation: OpenApiOperation) {
  assert.match(operation.responses["401"].description ?? "", /SESSION_REQUIRED/);
  assert.match(operation.responses["403"].description ?? "", /ORIGIN_REJECTED/);
  assert.match(operation.responses["403"].description ?? "", /FORBIDDEN/);
  assert.match(operation.responses["404"].description ?? "", /ORDER_NOT_FOUND/);
  for (const code of PAYMENT_CONFLICT_CODES) {
    assert.match(operation.responses["409"].description ?? "", new RegExp(code), code);
  }
}

function assertStrictBodyProperties(
  operation: OpenApiOperation,
  expected: readonly string[],
) {
  const schema = operation.requestBody?.content?.["application/json"]?.schema;
  assert.deepEqual(sortedKeys(schema?.properties ?? {}), expected);
  assert.equal(schema?.additionalProperties, false);
}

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
  findPayment: (where: { id?: number; targetOrderId?: number }) => unknown = () => null,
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
    paymentTransaction: {
      findFirst: async ({ where }: { where: { id?: number; targetOrderId?: number } }) => findPayment(where),
      findMany: async () => [],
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
  for (const query of [
    "transactionId=0", "transactionId=1&transactionId=2", "unknown=1",
    "includeReceiptEvidence=true", "transactionId=1&includeReceiptEvidence=false",
    "transactionId=1&includeReceiptEvidence=true&includeReceiptEvidence=true",
  ]) {
    const response = await fetch(`${base}${paymentSourcesPath(1)}?${query}`, {
      headers: { cookie: TEST_STAFF_COOKIE },
    });
    assert.equal(response.status, 400);
  }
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
  const body = paymentSourcesWithActivityOutput.parse(await response.json());
  assert.equal(body.qrIntent, null);
  assert.deepEqual(body.reconciliationTransactions, []);
  assert.equal(body.orderCode, "DH007");
  assert.equal(body.totalAmount, 70_000);
  assert.equal(body.collectedAmount, 30_000);
  assert.equal(body.refundedAmount, 10_000);
  assert.equal(body.dueAmount, 40_000);
  assert.equal(body.sources.items.dueAmount, 20_000);
  assert.equal(body.sources.eventSurcharges[0].dueAmount, 20_000);
});

test("opt-in receipt evidence reports only the tracked QR's confirmed rental allocations", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);
  const headers = { cookie: TEST_STAFF_COOKIE };
  const now = new Date();
  const rental = { id: 31, roomId: 2, checkedInAt: now, checkedOutAt: now, amount: 20_000 };
  const qr = {
    receivedInShiftId: 1, kind: "COLLECTION", method: "BANK_TRANSFER",
    amount: 20_000, status: "SUCCEEDED", requestKey: "receipt-evidence-fixture",
    requestFingerprint: "fixture", transferContent: "CAFEINN43",
    expiresAt: new Date(+now + 60_000), qrPayload: "fixture", createdAt: now,
  };
  const rentalAllocation = { amount: 20_000, orderId: null, eventSurchargeId: null, roomRentalId: rental.id };
  const itemsAllocation = { amount: 20_000, orderId: 7, eventSurchargeId: null, roomRentalId: null };
  const transactions = new Map([
    [43, { ...qr, id: 43, targetOrderId: 7, paymentAllocations: [rentalAllocation] }],
    [44, { ...qr, id: 44, targetOrderId: 7, paymentAllocations: [itemsAllocation] }],
    [45, { ...qr, id: 45, targetOrderId: 7, status: "PENDING", paymentAllocations: [] }],
    [46, { ...qr, id: 46, targetOrderId: 8, paymentAllocations: [] }],
  ]);
  const collectionReads: number[] = [];
  stubPaymentReadDb(
    ["sales.manage"],
    { id: 7, serviceType: "STUDY_ROOM", status: "OPEN", orderItems: [], eventSurcharges: [], roomRentals: [rental] },
    [{ ...rentalAllocation, refundRequests: [] }],
    ({ id, targetOrderId }) => {
      if (id === undefined) return null;
      const payment = transactions.get(id);
      if (targetOrderId !== undefined) return payment?.targetOrderId === targetOrderId ? payment : null;
      collectionReads.push(id);
      return payment?.status === "SUCCEEDED" ? payment : null;
    },
  );
  const read = async (id: number, include = true) => {
    const query = include ? "&includeReceiptEvidence=true" : "";
    const response = await fetch(`${base}${paymentSourcesPath(7)}?transactionId=${id}${query}`, { headers });
    assert.equal(response.status, 200);
    return paymentSourcesWithActivityOutput.parse(await response.json()).qrIntent;
  };

  const legacy = await read(43, false);
  assert.equal(legacy?.status, "SUCCEEDED");
  assert.equal(Object.hasOwn(legacy, "confirmedRentalIds"), false);
  assert.deepEqual((await read(43))?.confirmedRentalIds, [rental.id]);
  assert.deepEqual((await read(44))?.confirmedRentalIds, []);
  const pending = await read(45);
  assert.equal(pending?.status, "PENDING");
  assert.equal(Object.hasOwn(pending, "confirmedRentalIds"), false);
  assert.equal(await read(46), null);
  assert.deepEqual(collectionReads, [43, 44]);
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
    paymentSourcesWithActivityOutput,
  );
  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});

type PaymentRowBaseStub = {
  id: number;
  receivedInShiftId: number | null;
  kind: "COLLECTION" | "REFUND";
  method: "CASH" | "BANK_TRANSFER";
  amount: number;
  status: "PENDING" | "SUCCEEDED" | "RECONCILIATION_REQUIRED";
  requestKey: string | null;
  requestFingerprint: string | null;
  targetOrderId: number | null;
  createdAt: Date;
};

type CashRowStub = PaymentRowBaseStub & {
  cashTendered: number | null;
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
      findFirst: async () => null,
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
  await expectStaffWriteBoundaries(
    base,
    cashCollectionPath,
    validCashBody,
    invalidCashBodies,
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
  const operation = paymentPostOpenApiOperation(document, routePath);
  assertOperationResponses(
    operation,
    ["200", "201", "400", "401", "403", "404", "409", "500"],
    `POST ${routePath}`,
  );
  for (const code of ["INVALID_INPUT", "CASH_INSUFFICIENT"]) {
    assert.match(operation.responses["400"].description ?? "", new RegExp(code));
  }
  assertCommonPaymentResponses(operation);
  assert.match(
    operation.responses["200"].description ?? "",
    /original committed transaction and change.*current payment summary/,
  );
  const responseSchema =
    operation.responses["201"].content?.["application/json"]?.schema;
  assertZodSchemaMatches(responseSchema, cashCollectionOutput);
  assertStrictBodyProperties(operation, [
    "allocations",
    "amount",
    "cashTendered",
    "requestKey",
  ]);
  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});

const invalidQrIntentBodies = [
  {},
  { requestKey: "" },
  { requestKey: " qr-request-0001" },
  { requestKey: "a".repeat(129) },
  { ...validQrIntentBody, amount: 0 },
  { ...validQrIntentBody, amount: -1 },
  { ...validQrIntentBody, amount: 1.5 },
  { ...validQrIntentBody, amount: "50000" },
  { ...validQrIntentBody, amount: null },
  { ...validQrIntentBody, amount: MAX_UNSIGNED_INT + 1 },
  { ...validQrIntentBody, unexpected: true },
  "not-an-object",
];

type QrIntentRowStub = PaymentRowBaseStub & {
  transferContent: string | null;
  qrPayload: string | null;
  expiresAt: Date | null;
};

function existingQrIntentRow(
  overrides: Partial<QrIntentRowStub> = {},
): QrIntentRowStub {
  const amount = overrides.amount ?? 50_000;
  const transferContent = overrides.transferContent ?? "DH007T91";
  return {
    id: 91,
    receivedInShiftId: 3,
    kind: "COLLECTION",
    method: "BANK_TRANSFER",
    status: "PENDING",
    amount,
    transferContent,
    qrPayload: buildVietQrPayload({
      bankBin: qrPaymentConfig.vietQrBankBin,
      accountNumber: qrPaymentConfig.vietQrAccountNumber,
      amount,
      transferContent,
    }),
    requestKey: "qr-request-0001",
    requestFingerprint: qrIntentFingerprint(7, { amount }),
    targetOrderId: 7,
    expiresAt: new Date("2026-12-21T03:10:00.000Z"),
    createdAt: new Date("2026-12-21T03:00:00.000Z"),
    ...overrides,
  };
}

function stubQrIntentDb(
  permissions: string[],
  options: {
    existing?: QrIntentRowStub | null;
    order?: {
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
    } | null;
    shift?: { id: number } | null;
  } = {},
) {
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const auth = fakeAuthTx(staff(permissions)).tx;
  const existing = options.existing ?? null;
  const order =
    options.order === undefined
      ? {
          id: 7,
          serviceType: "DINE_IN" as const,
          status: "OPEN" as const,
          orderItems: [{ quantity: 2, cancelledQuantity: 0, unitPrice: 25_000 }],
          eventSurcharges: [],
          roomRentals: [],
        }
      : options.order;
  const shiftId = options.shift === undefined ? 3 : options.shift?.id ?? null;
  const state: {
    creates: number;
    createdData?: Record<string, unknown>;
  } = { creates: 0 };
  const tx = {
    ...auth,
    $queryRaw: (
      query: TemplateStringsArray | { sql: string; values: unknown[] },
      ...args: unknown[]
    ) => {
      const sql = "sql" in query ? query.sql : query.join("?");
      void args;
      if (sql.includes("auth_sessions")) return Promise.resolve([{ id: 7 }]);
      if (sql.includes("cashier_shifts")) {
        return Promise.resolve(shiftId === null ? [] : [{ id: shiftId }]);
      }
      if (sql.includes("FROM orders")) {
        return Promise.resolve(
          order === null ? [] : [{ id: order.id, status: order.status }],
        );
      }
      return Promise.resolve([]);
    },
    cashierShift: {
      findUnique: async () =>
        shiftId === null
          ? null
          : {
              id: shiftId,
              employeeId: 2,
              previousShiftId: null,
              openedAt: new Date("2026-12-21T02:00:00.000Z"),
              closedAt: null,
              openingCashAdjustment: 0,
              countedCash: null,
              explanation: null,
            },
    },
    order: { findUnique: async () => order },
    paymentAllocation: { findMany: async () => [] },
    paymentTransaction: {
      findUnique: async () => existing,
      findFirst: async () => null,
      create: async ({ data }: { data: Record<string, unknown> }) => {
        state.creates += 1;
        state.createdData = { ...data };
        return { id: 101 };
      },
      update: async ({
        where,
        data,
      }: {
        where: { id: number };
        data: Record<string, unknown>;
      }) => {
        const merged = { ...state.createdData, ...data };
        state.createdData = merged;
        return {
          id: where.id,
          receivedInShiftId: merged.receivedInShiftId,
          kind: merged.kind,
          method: merged.method,
          status: merged.status,
          amount: merged.amount,
          transferContent: merged.transferContent,
          qrPayload: merged.qrPayload,
          requestKey: merged.requestKey,
          requestFingerprint: merged.requestFingerprint,
          targetOrderId: merged.targetOrderId,
          expiresAt: merged.expiresAt,
          createdAt: new Date("2026-12-21T03:00:00.000Z"),
        };
      },
    },
  };
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (work: (transactionClient: typeof tx) => Promise<unknown>) =>
      work(tx),
  });
  return state;
}

test("qr intent creation requires a staff session, trusted origin, valid IDs, and valid body before storage", async (context) => {
  const base = await serve(createApp({ paymentConfig: qrPaymentConfig }), context);
  await expectStaffWriteBoundaries(
    base,
    qrIntentPath,
    validQrIntentBody,
    invalidQrIntentBodies,
  );
});

test("qr intent creation enforces sales.manage, reports unavailable QR configuration, and returns 404 for unknown orders", async (context) => {
  context.after(disconnectDatabase);
  const configuredBase = await serve(
    createApp({ paymentConfig: qrPaymentConfig }),
    context,
  );
  const headers = {
    cookie: TEST_STAFF_COOKIE,
    "content-type": "application/json",
  };
  stubQrIntentDb(["events.manage"]);
  const denied = await fetch(configuredBase + qrIntentPath(7), {
    method: "POST",
    headers,
    body: JSON.stringify(validQrIntentBody),
  });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, "FORBIDDEN");

  const unconfiguredBase = await serve(createApp(), context);
  stubQrIntentDb(["sales.manage"]);
  const unavailable = await fetch(unconfiguredBase + qrIntentPath(7), {
    method: "POST",
    headers,
    body: JSON.stringify(validQrIntentBody),
  });
  assert.equal(unavailable.status, 503);
  assert.equal((await unavailable.json()).error.code, "PAYMENT_QR_UNAVAILABLE");

  stubQrIntentDb(["sales.manage"], { order: null });
  const missing = await fetch(configuredBase + qrIntentPath(999), {
    method: "POST",
    headers,
    body: JSON.stringify({ ...validQrIntentBody, requestKey: "qr-missing-0001" }),
  });
  assert.equal(missing.status, 404);
  assert.equal((await missing.json()).error.code, "ORDER_NOT_FOUND");
});

test("qr intent creation commits a pending bank transfer intent and replay returns it without writing", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp({ paymentConfig: qrPaymentConfig }), context);
  const headers = {
    cookie: TEST_STAFF_COOKIE,
    "content-type": "application/json",
  };
  const state = stubQrIntentDb(["sales.manage"]);
  const created = await fetch(base + qrIntentPath(7), {
    method: "POST",
    headers,
    body: JSON.stringify(validQrIntentBody),
  });
  assert.equal(created.status, 201);
  assert.equal(created.headers.get("cache-control"), "private, no-store");
  const body = qrIntentOutput.parse(await created.json());
  assert.equal(state.creates, 1);
  assert.equal(body.transactionId, 101);
  assert.equal(body.orderId, 7);
  assert.equal(body.orderCode, "DH007");
  assert.equal(body.amount, 50_000);
  assert.equal(body.status, "PENDING");
  assert.equal(body.transferContent, "DH007T101");
  assert.equal(
    body.qrPayload,
    buildVietQrPayload({
      bankBin: qrPaymentConfig.vietQrBankBin,
      accountNumber: qrPaymentConfig.vietQrAccountNumber,
      amount: body.amount,
      transferContent: body.transferContent,
    }),
  );
  assert.equal(state.createdData?.kind, "COLLECTION");
  assert.equal(state.createdData?.method, "BANK_TRANSFER");
  assert.equal(state.createdData?.status, "PENDING");
  assert.equal(state.createdData?.receivedInShiftId, 3);
  assert.equal(state.createdData?.targetOrderId, 7);
  assert.equal(state.createdData?.transferContent, "DH007T101");
  assert.equal(state.createdData?.requestKey, "qr-request-0001");
  assert.equal(state.createdData?.requestFingerprint, qrIntentFingerprint(7, { amount: 50_000 }));
  const createdExpiresAt = state.createdData?.expiresAt;
  assert.ok(createdExpiresAt instanceof Date);
  assert.equal(body.expiresAt, createdExpiresAt.toISOString());

  const replayState = stubQrIntentDb(["sales.manage"], {
    existing: existingQrIntentRow(),
  });
  const replay = await fetch(base + qrIntentPath(7), {
    method: "POST",
    headers,
    body: JSON.stringify(validQrIntentBody),
  });
  assert.equal(replay.status, 200);
  const replayed = qrIntentOutput.parse(await replay.json());
  assert.equal(replayState.creates, 0);
  assert.equal(replayed.transactionId, 91);
  assert.equal(replayed.amount, 50_000);
  assert.equal(replayed.expiresAt, "2026-12-21T03:10:00.000Z");
  assert.equal(replayed.transferContent, "DH007T91");

  const conflictState = stubQrIntentDb(["sales.manage"], {
    existing: existingQrIntentRow({ requestFingerprint: "0".repeat(64) }),
  });
  const conflict = await fetch(base + qrIntentPath(7), {
    method: "POST",
    headers,
    body: JSON.stringify(validQrIntentBody),
  });
  assert.equal(conflict.status, 409);
  assert.equal((await conflict.json()).error.code, "PAYMENT_REQUEST_CONFLICT");
  assert.equal(conflictState.creates, 0);

  const originalQrPayload = buildVietQrPayload({
    bankBin: "970436",
    accountNumber: "9988776655",
    amount: 50_000,
    transferContent: "DH007",
  });
  const unconfiguredBase = await serve(createApp(), context);
  const rotatedState = stubQrIntentDb(["sales.manage"], {
    existing: existingQrIntentRow({ qrPayload: originalQrPayload }),
  });
  const replayedWithoutConfig = await fetch(
    unconfiguredBase + qrIntentPath(7),
    {
      method: "POST",
      headers,
      body: JSON.stringify(validQrIntentBody),
    },
  );
  assert.equal(replayedWithoutConfig.status, 200);
  const persistedReplay = qrIntentOutput.parse(
    await replayedWithoutConfig.json(),
  );
  assert.equal(rotatedState.creates, 0);
  assert.equal(persistedReplay.qrPayload, originalQrPayload);
});

test("OpenAPI documents the QR payment intent endpoint and its response schema", async (context) => {
  const base = await serve(createApp(), context);
  const document = await fetchOpenApiDocument(base);
  const routePath = "/api/v1/orders/{orderId}/payments/qr-intents";
  const operation = paymentPostOpenApiOperation(document, routePath);
  assertOperationResponses(
    operation,
    ["200", "201", "400", "401", "403", "404", "409", "500", "503"],
    `POST ${routePath}`,
  );
  assert.match(operation.responses["400"].description ?? "", /INVALID_INPUT/);
  assertCommonPaymentResponses(operation);
  assert.match(operation.responses["503"].description ?? "", /PAYMENT_QR_UNAVAILABLE/);
  assertZodSchemaMatches(
    operation.responses["201"].content?.["application/json"]?.schema,
    qrIntentOutput,
  );
  assertZodSchemaMatches(
    operation.responses["200"].content?.["application/json"]?.schema,
    qrIntentOutput,
  );
  assertStrictBodyProperties(operation, ["amount", "requestKey"]);
  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});

const webhookPaymentConfig = {
  webhookSecret: TEST_WEBHOOK_SECRET,
  webhookMaxDriftSeconds: 300,
};

const sampleWebhookPayload: SePayTestPayload = {
  id: 92704,
  gateway: "Vietcombank",
  transactionDate: "2026-12-21 10:00:00",
  accountNumber: "0123456789",
  code: null,
  content: "MBVCB.123456.DH042.CT tu NGUYEN VAN A",
  transferType: "in",
  transferAmount: 50_000,
  referenceCode: "FT26092212345",
};

function stubFailIfDbTouched() {
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: () => {
      throw new Error("database must not be accessed");
    },
  });
}

test("payment webhook rejects unconfigured secret, missing or malformed headers, bad signatures, and stale timestamps with 401 before DB access", async (context) => {
  context.after(disconnectDatabase);
  stubFailIfDbTouched();

  const unconfiguredBase = await serve(createApp(), context);
  const unconfigured = await postSignedWebhook(
    unconfiguredBase,
    sampleWebhookPayload,
  );
  assert.equal(unconfigured.status, 401);
  assert.equal((await unconfigured.json()).error.code, "WEBHOOK_AUTH_FAILED");

  const base = await serve(
    createApp({ paymentConfig: webhookPaymentConfig }),
    context,
  );
  const nowSec = Math.floor(Date.now() / 1000);
  const cases: {
    label: string;
    options: Parameters<typeof postSignedWebhook>[2];
  }[] = [
    { label: "missing signature", options: { headers: { "x-sepay-signature": undefined } } },
    { label: "missing timestamp", options: { headers: { "x-sepay-timestamp": undefined } } },
    { label: "wrong prefix", options: { headers: { "x-sepay-signature": "sha512=" + "a".repeat(64) } } },
    { label: "short signature", options: { headers: { "x-sepay-signature": "sha256=deadbeef" } } },
    { label: "non-integer timestamp", options: { headers: { "x-sepay-timestamp": "123.45" } } },
    { label: "wrong secret", options: { secret: "another-secret-0123456789" } },
    { label: "tampered signature", options: { headers: { "x-sepay-signature": "sha256=" + "0".repeat(64) } } },
    { label: "stale past timestamp", options: { timestamp: nowSec - 360 } },
    { label: "stale future timestamp", options: { timestamp: nowSec + 360 } },
    { label: "wrong content-type", options: { contentType: "text/plain" } },
  ];
  await Promise.all(
    cases.map(async (testCase) => {
      const response = await postSignedWebhook(
        base,
        sampleWebhookPayload,
        testCase.options,
      );
      assert.equal(response.status, 401, testCase.label);
      assert.equal(
        (await response.json()).error.code,
        "WEBHOOK_AUTH_FAILED",
        testCase.label,
      );
    }),
  );
});

test("payment webhook accepts raw-byte HMAC outside trustedWrites, supports uppercase hex, and ignores outgoing transfers without DB writes", async (context) => {
  context.after(disconnectDatabase);
  stubFailIfDbTouched();
  const base = await serve(
    createApp({ paymentConfig: webhookPaymentConfig }),
    context,
  );
  // Pretty-printed JSON with extra whitespace proves HMAC verifies raw wire bytes, not re-serialized JSON.
  const outgoingRaw = JSON.stringify(
    { ...sampleWebhookPayload, transferType: "out" },
    null,
    2,
  );
  const response = await postSignedWebhook(base, outgoingRaw, {
    uppercaseHex: true,
    headers: { Origin: "https://sepay.example" },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), { success: true });
});

test("OpenAPI documents the payment webhook endpoint with SePay HMAC security separate from staff cookie auth", async (context) => {
  const base = await serve(createApp(), context);
  const document = (await fetchOpenApiDocument(base)) as {
    components?: { securitySchemes?: Record<string, unknown> };
    paths: Record<string, Partial<Record<"get" | "post" | "patch" | "delete", OpenApiOperation>>>;
  };
  const routePath = "/api/v1/webhooks/payments";
  const operation = document.paths[routePath]?.post;
  assert.ok(operation, `POST ${routePath}`);
  assert.deepEqual(operation.security, [
    { sePaySignature: [], sePayTimestamp: [] },
  ]);
  assert.ok(document.components?.securitySchemes?.sePaySignature);
  assert.ok(document.components?.securitySchemes?.sePayTimestamp);
  assertOperationResponses(
    operation,
    ["200", "400", "401", "413", "500"],
    `POST ${routePath}`,
  );
  assert.match(operation.responses["401"].description ?? "", /WEBHOOK_AUTH_FAILED/);
  assert.deepEqual(
    sortedKeys(
      operation.responses["200"].content?.["application/json"]?.schema?.properties ?? {},
    ),
    ["success"],
  );
});

test("payment webhook rejects malformed JSON with 400 and oversized payloads with 413 after HMAC verification", async (context) => {
  context.after(disconnectDatabase);
  stubFailIfDbTouched();
  const base = await serve(
    createApp({ paymentConfig: webhookPaymentConfig }),
    context,
  );
  const malformed = await postSignedWebhook(base, "{not-valid-json");
  assert.equal(malformed.status, 400);
  assert.equal((await malformed.json()).error.code, "INVALID_INPUT");

  const oversized = JSON.stringify({
    ...sampleWebhookPayload,
    content: "x".repeat(70 * 1024),
  });
  const tooLarge = await postSignedWebhook(base, oversized);
  assert.equal(tooLarge.status, 413);
  assert.equal((await tooLarge.json()).error.code, "REQUEST_TOO_LARGE");
});

const validReconcileBody = {
  reconciliationNote: "Matched bank transfer to the order",
  allocations: [{ orderId: 7, amount: 50_000 }],
};

const invalidReconcileBodies = [
  {},
  { reconciliationNote: "", allocations: validReconcileBody.allocations },
  { reconciliationNote: "   ", allocations: validReconcileBody.allocations },
  {
    reconciliationNote: "a".repeat(256),
    allocations: validReconcileBody.allocations,
  },
  { reconciliationNote: 7, allocations: validReconcileBody.allocations },
  { reconciliationNote: validReconcileBody.reconciliationNote },
  { reconciliationNote: validReconcileBody.reconciliationNote, allocations: [] },
  {
    reconciliationNote: validReconcileBody.reconciliationNote,
    allocations: [{}],
  },
  {
    reconciliationNote: validReconcileBody.reconciliationNote,
    allocations: [{ orderId: 7, eventSurchargeId: 3, amount: 50_000 }],
  },
  {
    reconciliationNote: validReconcileBody.reconciliationNote,
    allocations: [{ orderId: 7, amount: 0 }],
  },
  {
    reconciliationNote: validReconcileBody.reconciliationNote,
    allocations: [{ orderId: 7, amount: -1 }],
  },
  {
    reconciliationNote: validReconcileBody.reconciliationNote,
    allocations: [{ orderId: 7, amount: 1.5 }],
  },
  {
    reconciliationNote: validReconcileBody.reconciliationNote,
    allocations: [{ orderId: 7, amount: "50000" }],
  },
  {
    reconciliationNote: validReconcileBody.reconciliationNote,
    allocations: [{ orderId: 7, amount: MAX_UNSIGNED_INT + 1 }],
  },
  {
    reconciliationNote: validReconcileBody.reconciliationNote,
    allocations: [
      { orderId: 7, amount: 20_000 },
      { orderId: 7, amount: 30_000 },
    ],
  },
  {
    reconciliationNote: validReconcileBody.reconciliationNote,
    allocations: [{ eventSurchargeId: 3, amount: 50_000, extra: 1 }],
  },
  {
    reconciliationNote: validReconcileBody.reconciliationNote,
    allocations: [{ orderId: 7, amount: 50_000 }],
    unexpected: true,
  },
  "not-an-object",
];

test("reconciliation endpoints require a staff session, trusted origin, valid IDs, query, and body before storage", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffWriteBoundaries(
    base,
    reconcilePath,
    validReconcileBody,
    invalidReconcileBodies,
  );
  await expectStaffSessionRequired(base, [["GET", reconciliationListPath]]);
  await expectInvalidQueries(
    base,
    reconciliationListPath,
    [
      "page=0",
      "page=-1",
      "page=abc",
      "page=1.5",
      "pageSize=0",
      "pageSize=51",
      "pageSize=abc",
      "unknown=1",
    ],
    TEST_STAFF_COOKIE,
  );
});

const reconciliationRows = [
  {
    id: 105,
    method: "BANK_TRANSFER" as const,
    amount: 50_000,
    bankReference: "FT-RECON-LIST-1",
    transferContent: "DH007",
    receivedInShiftId: null,
    reconciliationNote: "Unmatched transfer",
    createdAt: new Date("2026-12-21T03:00:00.000Z"),
    updatedAt: new Date("2026-12-21T03:05:00.000Z"),
  },
  {
    id: 104,
    method: "CASH" as const,
    amount: 20_000,
    bankReference: null,
    transferContent: null,
    receivedInShiftId: 3,
    reconciliationNote: "Cash awaiting reconciliation",
    createdAt: new Date("2026-12-21T02:00:00.000Z"),
    updatedAt: new Date("2026-12-21T02:10:00.000Z"),
  },
];

function stubReconciliationListDb(
  permissions: string[],
  totalItems = reconciliationRows.length,
) {
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const auth = fakeAuthTx(staff(permissions)).tx;
  const state: {
    listArgs?: Record<string, unknown>;
    countArgs?: Record<string, unknown>;
    isolationLevels: (string | undefined)[];
  } = { isolationLevels: [] };
  const tx = {
    ...auth,
    paymentTransaction: {
      findMany: async (args: Record<string, unknown>) => {
        state.listArgs = args;
        return reconciliationRows;
      },
      count: async (args: Record<string, unknown>) => {
        state.countArgs = args;
        return totalItems;
      },
    },
  };
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (
      work: (transactionClient: typeof tx) => Promise<unknown>,
      options?: { isolationLevel?: string },
    ) => {
      state.isolationLevels.push(options?.isolationLevel);
      return work(tx);
    },
  });
  return state;
}

test("reconciliation list authorizes refunds.approve or reports.read and reads one RepeatableRead snapshot", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);
  const headers = { cookie: TEST_STAFF_COOKIE };

  stubReconciliationListDb(["sales.manage"]);
  const denied = await fetch(base + reconciliationListPath, { headers });
  assert.equal(denied.status, 403);
  assert.equal((await denied.json()).error.code, "FORBIDDEN");

  const approverState = stubReconciliationListDb(["refunds.approve"]);
  const listed = await fetch(base + reconciliationListPath, { headers });
  assert.equal(listed.status, 200);
  const body = reconciliationListOutput.parse(await listed.json());
  assert.deepEqual(
    body.items.map((item) => ({
      transactionId: item.transactionId,
      method: item.method,
      amount: item.amount,
      bankReference: item.bankReference,
      transferContent: item.transferContent,
      receivedInShiftId: item.receivedInShiftId,
      reconciliationNote: item.reconciliationNote,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })),
    [
      {
        transactionId: 105,
        method: "BANK_TRANSFER",
        amount: 50_000,
        bankReference: "FT-RECON-LIST-1",
        transferContent: "DH007",
        receivedInShiftId: null,
        reconciliationNote: "Unmatched transfer",
        createdAt: "2026-12-21T03:00:00.000Z",
        updatedAt: "2026-12-21T03:05:00.000Z",
      },
      {
        transactionId: 104,
        method: "CASH",
        amount: 20_000,
        bankReference: null,
        transferContent: null,
        receivedInShiftId: 3,
        reconciliationNote: "Cash awaiting reconciliation",
        createdAt: "2026-12-21T02:00:00.000Z",
        updatedAt: "2026-12-21T02:10:00.000Z",
      },
    ],
  );
  assert.deepEqual(body.pagination, {
    page: 1,
    pageSize: 10,
    totalItems: 2,
    totalPages: 1,
  });
  assert.deepEqual(approverState.listArgs?.where, {
    kind: "COLLECTION",
    status: "RECONCILIATION_REQUIRED",
  });
  assert.deepEqual(approverState.listArgs?.orderBy, [
    { createdAt: "desc" },
    { id: "desc" },
  ]);
  assert.equal(approverState.listArgs?.skip, 0);
  assert.equal(approverState.listArgs?.take, 10);
  assert.deepEqual(approverState.countArgs?.where, {
    kind: "COLLECTION",
    status: "RECONCILIATION_REQUIRED",
  });
  assert.deepEqual(approverState.isolationLevels, [
    "ReadCommitted",
    "RepeatableRead",
  ]);

  const reporterState = stubReconciliationListDb(["reports.read"], 5);
  const secondPage = await fetch(
    base + reconciliationListPath + "?page=2&pageSize=2",
    { headers },
  );
  assert.equal(secondPage.status, 200);
  const page = reconciliationListOutput.parse(await secondPage.json());
  assert.deepEqual(page.pagination, {
    page: 2,
    pageSize: 2,
    totalItems: 5,
    totalPages: 3,
  });
  assert.equal(reporterState.listArgs?.skip, 2);
  assert.equal(reporterState.listArgs?.take, 2);
  assert.deepEqual(reporterState.isolationLevels, [
    "ReadCommitted",
    "RepeatableRead",
  ]);
});

function stubReconcileAuthorizationDb(permissions: string[]) {
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  const auth = fakeAuthTx(staff(permissions)).tx;
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: async (work: (transactionClient: typeof auth) => Promise<unknown>) =>
      work(auth),
  });
}

test("manual reconciliation requires refunds.approve before acquiring any lock", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);
  const headers = {
    cookie: TEST_STAFF_COOKIE,
    "content-type": "application/json",
  };
  for (const permissions of [
    ["sales.manage", "refunds.request"],
    ["reports.read"],
  ]) {
    stubReconcileAuthorizationDb(permissions);
    const response = await fetch(base + reconcilePath(7), {
      method: "POST",
      headers,
      body: JSON.stringify(validReconcileBody),
    });
    assert.equal(response.status, 403, permissions.join(","));
    assert.equal((await response.json()).error.code, "FORBIDDEN");
  }
});

test("OpenAPI documents the reconciliation queue and manual resolution endpoints", async (context) => {
  const base = await serve(createApp(), context);
  const document = await fetchOpenApiDocument(base);

  const listPath = "/api/v1/payments/reconciliation";
  const listOperation = openApiStaffOnlyOperations(document, listPath, [
    "get",
  ]).get;
  assert.ok(listOperation);
  assert.match(listOperation.description ?? "", /refunds\.approve/);
  assert.match(listOperation.description ?? "", /reports\.read/);
  assertOperationResponses(
    listOperation,
    ["200", "400", "401", "403", "500"],
    `GET ${listPath}`,
  );
  assert.match(listOperation.responses["400"].description ?? "", /INVALID_INPUT/);
  assert.match(listOperation.responses["401"].description ?? "", /SESSION_REQUIRED/);
  assert.match(listOperation.responses["403"].description ?? "", /FORBIDDEN/);
  assertZodSchemaMatches(
    listOperation.responses["200"].content?.["application/json"]?.schema,
    reconciliationListOutput,
  );
  assert.deepEqual(
    sortedKeys(
      Object.fromEntries(
        (listOperation.parameters ?? []).map((parameter) => [parameter.name, true]),
      ),
    ),
    ["page", "pageSize"],
  );

  const reconcilePathTemplate = "/api/v1/payments/{transactionId}/reconcile";
  const reconcileOperation = openApiStaffOnlyOperations(
    document,
    reconcilePathTemplate,
    ["post"],
  ).post;
  assert.ok(reconcileOperation);
  assert.match(reconcileOperation.description ?? "", /refunds\.approve/);
  assertOperationResponses(
    reconcileOperation,
    ["200", "400", "401", "403", "404", "409", "500"],
    `POST ${reconcilePathTemplate}`,
  );
  assert.match(reconcileOperation.responses["400"].description ?? "", /INVALID_INPUT/);
  assert.match(reconcileOperation.responses["401"].description ?? "", /SESSION_REQUIRED/);
  assert.match(reconcileOperation.responses["403"].description ?? "", /ORIGIN_REJECTED/);
  assert.match(reconcileOperation.responses["403"].description ?? "", /FORBIDDEN/);
  assert.match(
    reconcileOperation.responses["404"].description ?? "",
    /PAYMENT_TRANSACTION_NOT_FOUND/,
  );
  for (const code of [
    "SHIFT_NOT_OPEN",
    "PAYMENT_NOT_RECONCILABLE",
    "PAYMENT_EXCEEDS_DUE",
    "ORDER_CANCELLED",
    "ORDER_ALREADY_PAID",
  ]) {
    assert.match(
      reconcileOperation.responses["409"].description ?? "",
      new RegExp(code),
      code,
    );
  }
  assertZodSchemaMatches(
    reconcileOperation.responses["200"].content?.["application/json"]?.schema,
    reconciliationResolutionOutput,
  );
  assertStrictBodyProperties(reconcileOperation, [
    "allocations",
    "reconciliationNote",
  ]);
  const returnPath = "/api/v1/payments/{transactionId}/record-return";
  const returnOperation = openApiStaffOnlyOperations(document, returnPath, ["post"]).post;
  assert.ok(returnOperation);
  assertOperationResponses(returnOperation, ["200", "400", "401", "403", "404", "409", "500"], `POST ${returnPath}`);
  assertStrictBodyProperties(returnOperation, ["returnReference"]);
  assertZodSchemaMatches(
    returnOperation.responses["200"].content?.["application/json"]?.schema,
    bankTransferReturnOutput,
  );
  assert.equal((await fetch(`${base}/api-docs/`)).status, 200);
});
