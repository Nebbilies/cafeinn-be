import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import {
  DISPLAY_GUEST_RATE_LIMIT_PER_MINUTE,
  PAYMENT_ERROR_CODES,
} from "../src/modules/payments/payments.constants.ts";
import {
  closeDisplaySession,
  rotateDisplaySessionToken,
  updateDisplaySession,
} from "../src/modules/payments/payments.display.service.ts";
import {
  createInMemoryDisplaySessionStore,
  generateDisplaySessionId,
  generateDisplaySessionToken,
} from "../src/modules/payments/payments.display.store.ts";
import {
  deliverReceipt,
  readReceipt,
} from "../src/modules/payments/payments.receipt.service.ts";
import type { DisplaySessionRecord } from "../src/modules/payments/payments.display.types.ts";
import { fakeAuthTx, staff } from "./support/auth-fixture.ts";
import {
  assertOperationResponses,
  expectForeignOriginRejected,
  expectInvalidBodies,
  expectInvalidIds,
  expectRateLimited,
  expectStaffSessionRequired,
  fetchOpenApiDocument,
  INVALID_RESOURCE_IDS,
  openApiStaffOnlyOperations,
  TEST_STAFF_COOKIE,
  type StaffRequestCase,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";

const FIXED_NOW = new Date("2026-12-24T10:00:00.000Z");
const VALID_DISPLAY_SESSION_ID = "3f5a7c20-2b3d-4e5f-8a9b-0c1d2e3f4a5b";

const displaySessionsPath = "/api/v1/payments/display-sessions";
const displaySessionPath = (sessionId: string) =>
  `${displaySessionsPath}/${sessionId}`;
const rotateDisplaySessionPath = (sessionId: string) =>
  `${displaySessionPath(sessionId)}/rotate`;
const closeDisplaySessionPath = (sessionId: string) =>
  `${displaySessionPath(sessionId)}/close`;
const receiptPath = (transactionId: string | number) =>
  `/api/v1/payments/${transactionId}/receipt`;
const reprintReceiptPath = (transactionId: string | number) =>
  `${receiptPath(transactionId)}/reprint`;
const deliverReceiptPath = (transactionId: string | number) =>
  `${receiptPath(transactionId)}/deliver`;
const publicDisplayPath = (token: string) =>
  `/api/v1/public/display/${token}`;

const validCreateDisplayBody = { orderId: 7, method: "CASH" };

const staffEndpointCases: readonly StaffRequestCase[] = [
  ["POST", displaySessionsPath, validCreateDisplayBody],
  [
    "PATCH",
    displaySessionPath(VALID_DISPLAY_SESSION_ID),
    { method: "BANK_TRANSFER" },
  ],
  ["POST", rotateDisplaySessionPath(VALID_DISPLAY_SESSION_ID)],
  ["POST", closeDisplaySessionPath(VALID_DISPLAY_SESSION_ID)],
  ["POST", receiptPath(91)],
  ["GET", receiptPath(91)],
  ["POST", reprintReceiptPath(91)],
  ["POST", deliverReceiptPath(91), { channel: "PRINT" }],
];

const mutatingStaffEndpointCases = staffEndpointCases
  .filter(([method]) => method !== "GET")
  .map(([method, path]) => [method, path] as const);

function displaySessionRecord(
  overrides: Partial<DisplaySessionRecord> = {},
): DisplaySessionRecord {
  return {
    sessionId: VALID_DISPLAY_SESSION_ID,
    token: "a".repeat(64),
    orderId: 7,
    method: "CASH",
    status: "ACTIVE",
    createdByEmployeeId: 7,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    expiresAt: new Date(FIXED_NOW.getTime() + 60_000),
    closedAt: null,
    qrValidAfter: null,
    ...overrides,
  };
}

function installTransactionStub(tx: object = {}) {
  const client = getPrisma("mysql://user:password@localhost:3306/unused");
  Object.defineProperty(client, "$transaction", {
    configurable: true,
    value: (work: (transactionClient: object) => Promise<unknown>) =>
      Promise.resolve().then(() => work(tx)),
  });
}

async function expectDisplayError(
  base: string,
  path: string,
  status: number,
  code: string,
) {
  const response = await fetch(base + path);
  assert.equal(response.status, status, path);
  assert.equal(response.headers.get("cache-control"), "private, no-store", path);
  assert.equal((await response.json()).error.code, code, path);
}

test("staff display and receipt endpoints require a session and reject foreign-origin mutations", async (context) => {
  const base = await serve(createApp(), context);
  await expectStaffSessionRequired(base, staffEndpointCases);
  await expectForeignOriginRejected(base, mutatingStaffEndpointCases);
});

test("staff display and receipt endpoints require sales.manage before running business logic", async (context) => {
  context.after(disconnectDatabase);
  installTransactionStub(fakeAuthTx(staff(["events.manage"])).tx);
  const base = await serve(createApp(), context);
  await Promise.all(
    staffEndpointCases.map(async ([method, path, body]) => {
      const label = `${method} ${path}`;
      const response = await fetch(base + path, {
        method,
        headers: {
          cookie: TEST_STAFF_COOKIE,
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      assert.equal(response.status, 403, label);
      assert.equal((await response.json()).error.code, "FORBIDDEN", label);
    }),
  );
});

test("display and receipt endpoints reject malformed identifiers, bodies, and tokens with INVALID_INPUT", async (context) => {
  const base = await serve(createApp(), context);
  const cookie = { cookie: TEST_STAFF_COOKIE };

  await expectInvalidIds(
    base,
    ["abc", "0", "12345"],
    [
      {
        path: displaySessionPath,
        method: "PATCH",
        body: { method: "CASH" },
      },
      { path: rotateDisplaySessionPath, method: "POST" },
      { path: closeDisplaySessionPath, method: "POST" },
    ],
    cookie,
  );

  await expectInvalidBodies(
    base,
    "POST",
    displaySessionsPath,
    [
      {},
      { orderId: 0, method: "CASH" },
      { orderId: "abc", method: "CASH" },
      { orderId: "7", method: "CASH" },
      { orderId: 7 },
      { orderId: 7, method: "CARD" },
      { orderId: 7, method: "CASH", extra: true },
      "not-an-object",
    ],
    TEST_STAFF_COOKIE,
  );

  await expectInvalidBodies(
    base,
    "PATCH",
    displaySessionPath(VALID_DISPLAY_SESSION_ID),
    [
      {},
      { orderId: 0 },
      { orderId: "7" },
      { method: "CARD" },
      { method: "CASH", extra: true },
    ],
    TEST_STAFF_COOKIE,
  );

  const invalidTransactionIds = [...INVALID_RESOURCE_IDS, "01"];
  await expectInvalidIds(
    base,
    invalidTransactionIds,
    [
      { path: receiptPath, method: "GET" },
      { path: receiptPath, method: "POST" },
      { path: reprintReceiptPath, method: "POST" },
      {
        path: deliverReceiptPath,
        method: "POST",
        body: { channel: "PRINT" },
      },
    ],
    cookie,
  );

  await expectInvalidBodies(
    base,
    "POST",
    deliverReceiptPath(91),
    [
      {},
      { channel: "SMS" },
      { channel: "PRINT", recipient: "guest@example.com" },
      { channel: "EMAIL" },
      { channel: "EMAIL", recipient: "" },
      { channel: "EMAIL", recipient: "   " },
      { channel: "EMAIL", recipient: "not-an-email" },
      { channel: "EMAIL", recipient: `${"a".repeat(101)}@example.com` },
      { channel: "EMAIL", recipient: "guest@example.com", extra: true },
      { channel: "PRINT", copyKind: "THIRD" },
      { channel: "EMAIL", recipient: "guest@example.com", copyKind: "THIRD" },
      "not-an-object",
    ],
    TEST_STAFF_COOKIE,
  );

  const malformedTokens = [
    "abc",
    "a".repeat(63),
    "a".repeat(65),
    "A".repeat(64),
    "g".repeat(64),
    "a".repeat(63) + "-",
  ];
  await Promise.all(
    malformedTokens.map(async (token) => {
      const response = await fetch(base + publicDisplayPath(token));
      assert.equal(response.status, 400, token);
      assert.equal((await response.json()).error.code, "INVALID_INPUT", token);
    }),
  );
});

test("guest display rejects every mutating method with 405 and cache-preventing headers", async (context) => {
  const base = await serve(createApp(), context);
  const path = publicDisplayPath("a".repeat(64));
  await Promise.all(
    ["POST", "PUT", "PATCH", "DELETE"].map(async (method) => {
      const response = await fetch(base + path, { method });
      assert.equal(response.status, 405, method);
      assert.equal(response.headers.get("allow"), "GET, HEAD", method);
      assert.equal(response.headers.get("cache-control"), "private, no-store", method);
      assert.equal((await response.json()).error.code, "METHOD_NOT_ALLOWED", method);
    }),
  );
});

test("guest display returns DISPLAY_SESSION_NOT_FOUND for unknown and rotated tokens", async (context) => {
  context.after(disconnectDatabase);
  installTransactionStub();
  const store = createInMemoryDisplaySessionStore();
  const rotatedFromToken = "1".repeat(64);
  const rotatedToToken = "2".repeat(64);
  const session = displaySessionRecord({ token: rotatedFromToken });
  store.create(session);
  store.rotateToken(
    session.sessionId,
    rotatedToToken,
    new Date(FIXED_NOW.getTime() + 120_000),
    FIXED_NOW,
  );
  const base = await serve(
    createApp({ displayDeps: { store, now: () => FIXED_NOW } }),
    context,
  );

  await expectDisplayError(
    base,
    publicDisplayPath("f".repeat(64)),
    404,
    PAYMENT_ERROR_CODES.DISPLAY_SESSION_NOT_FOUND,
  );
  await expectDisplayError(
    base,
    publicDisplayPath(rotatedFromToken),
    404,
    PAYMENT_ERROR_CODES.DISPLAY_SESSION_NOT_FOUND,
  );
});

test("guest display returns 410 for closed and expired sessions", async (context) => {
  context.after(disconnectDatabase);
  installTransactionStub();

  const closedStore = createInMemoryDisplaySessionStore();
  const closedSession = displaySessionRecord({ token: "3".repeat(64) });
  closedStore.create(closedSession);
  closedStore.close(closedSession.sessionId, FIXED_NOW);
  const closedBase = await serve(
    createApp({ displayDeps: { store: closedStore, now: () => FIXED_NOW } }),
    context,
  );
  await expectDisplayError(
    closedBase,
    publicDisplayPath(closedSession.token),
    410,
    PAYMENT_ERROR_CODES.DISPLAY_SESSION_CLOSED,
  );

  const expiredStore = createInMemoryDisplaySessionStore();
  const expiredSession = displaySessionRecord({
    sessionId: "4f5a7c20-2b3d-4e5f-8a9b-0c1d2e3f4a5b",
    token: "4".repeat(64),
    expiresAt: FIXED_NOW,
  });
  expiredStore.create(expiredSession);
  const expiredBase = await serve(
    createApp({ displayDeps: { store: expiredStore, now: () => FIXED_NOW } }),
    context,
  );
  await expectDisplayError(
    expiredBase,
    publicDisplayPath(expiredSession.token),
    410,
    PAYMENT_ERROR_CODES.DISPLAY_SESSION_EXPIRED,
  );
});

test("guest display read enforces its per-address rate limit with cache-preventing headers", async (context) => {
  const base = await serve(createApp(), context);
  const path = publicDisplayPath("not-a-token");
  await expectRateLimited(
    "guest display",
    DISPLAY_GUEST_RATE_LIMIT_PER_MINUTE,
    () => fetch(base + path),
    400,
  );
  const limited = await fetch(base + path);
  assert.equal(limited.status, 429);
  assert.equal(limited.headers.get("cache-control"), "private, no-store");
  assert.equal((await limited.json()).error.code, "RATE_LIMITED");
});

test("display session generators produce unique 64-character lowercase hex tokens and UUID session IDs", () => {
  const tokens = Array.from({ length: 16 }, () =>
    generateDisplaySessionToken(),
  );
  for (const token of tokens) {
    assert.match(token, /^[0-9a-f]{64}$/);
  }
  assert.equal(new Set(tokens).size, tokens.length);

  const sessionIds = Array.from({ length: 16 }, () =>
    generateDisplaySessionId(),
  );
  for (const sessionId of sessionIds) {
    assert.match(
      sessionId,
      /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/,
    );
  }
  assert.equal(new Set(sessionIds).size, sessionIds.length);
});

test("display session store rotates tokens immediately and refreshes expiry", () => {
  const store = createInMemoryDisplaySessionStore();
  const initial = displaySessionRecord();
  store.create(initial);
  const nextToken = "b".repeat(64);
  const nextExpiresAt = new Date(FIXED_NOW.getTime() + 120_000);
  const updatedAt = new Date(FIXED_NOW.getTime() + 5_000);

  const rotated = store.rotateToken(
    initial.sessionId,
    nextToken,
    nextExpiresAt,
    updatedAt,
  );
  assert.ok(rotated);
  assert.equal(rotated.sessionId, initial.sessionId);
  assert.equal(rotated.token, nextToken);
  assert.equal(rotated.expiresAt.toISOString(), nextExpiresAt.toISOString());
  assert.ok(rotated.expiresAt.getTime() > initial.expiresAt.getTime());
  assert.equal(rotated.updatedAt.toISOString(), updatedAt.toISOString());
  assert.equal(store.findByToken(initial.token), null);
  assert.deepEqual(store.findByToken(nextToken), rotated);
  assert.deepEqual(store.findById(initial.sessionId), rotated);
});

test("display session store keeps closed records until expiry and sweeps expired records", () => {
  const store = createInMemoryDisplaySessionStore();
  const expiringSession = displaySessionRecord({
    sessionId: "5f5a7c20-2b3d-4e5f-8a9b-0c1d2e3f4a5b",
    token: "5".repeat(64),
    expiresAt: new Date(FIXED_NOW.getTime() - 1),
  });
  const activeSession = displaySessionRecord({
    sessionId: "6f5a7c20-2b3d-4e5f-8a9b-0c1d2e3f4a5b",
    token: "6".repeat(64),
    expiresAt: new Date(FIXED_NOW.getTime() + 60_000),
  });
  const closedSession = displaySessionRecord({
    sessionId: "7f5a7c20-2b3d-4e5f-8a9b-0c1d2e3f4a5b",
    token: "7".repeat(64),
    expiresAt: new Date(FIXED_NOW.getTime() + 30_000),
  });
  store.create(expiringSession);
  store.create(activeSession);
  store.create(closedSession);

  const closedAt = new Date(FIXED_NOW.getTime() - 10_000);
  const closed = store.close(closedSession.sessionId, closedAt);
  assert.ok(closed);
  assert.equal(closed.status, "CLOSED");
  assert.equal(closed.closedAt?.toISOString(), closedAt.toISOString());
  assert.equal(store.findByToken(closedSession.token)?.status, "CLOSED");
  assert.equal(
    store.findById(closedSession.sessionId)?.closedAt?.toISOString(),
    closedAt.toISOString(),
  );

  assert.equal(store.sweepExpired(FIXED_NOW), 1);
  assert.equal(store.findById(expiringSession.sessionId), null);
  assert.equal(store.findByToken(expiringSession.token), null);
  assert.ok(store.findById(activeSession.sessionId));
  assert.ok(store.findById(closedSession.sessionId));
  assert.equal(store.findByToken(closedSession.token)?.status, "CLOSED");

  assert.equal(store.sweepExpired(new Date(closedSession.expiresAt.getTime())), 1);
  assert.equal(store.findById(closedSession.sessionId), null);
  assert.equal(store.findByToken(closedSession.token), null);
  assert.ok(store.findById(activeSession.sessionId));
});

test("display session store invalidates QR validity on order or method changes and rejects duplicate keys", () => {
  const store = createInMemoryDisplaySessionStore();
  const initial = displaySessionRecord();
  store.create(initial);
  assert.throws(() => store.create(initial));
  assert.throws(() =>
    store.create(
      displaySessionRecord({
        sessionId: "8f5a7c20-2b3d-4e5f-8a9b-0c1d2e3f4a5b",
      }),
    ),
  );

  const unchanged = store.update(initial.sessionId, {
    orderId: initial.orderId,
    method: initial.method,
    updatedAt: new Date(FIXED_NOW.getTime() + 1_000),
  });
  assert.ok(unchanged);
  assert.equal(unchanged.qrValidAfter, null);

  const methodChangedAt = new Date(FIXED_NOW.getTime() + 2_000);
  const methodChanged = store.update(initial.sessionId, {
    method: "BANK_TRANSFER",
    updatedAt: methodChangedAt,
  });
  assert.ok(methodChanged);
  assert.equal(methodChanged.qrValidAfter?.toISOString(), methodChangedAt.toISOString());

  const repeatUpdate = store.update(initial.sessionId, {
    method: "BANK_TRANSFER",
    updatedAt: new Date(FIXED_NOW.getTime() + 3_000),
  });
  assert.ok(repeatUpdate);
  assert.equal(repeatUpdate.qrValidAfter?.toISOString(), methodChangedAt.toISOString());

  const orderChangedAt = new Date(FIXED_NOW.getTime() + 4_000);
  const orderChanged = store.update(initial.sessionId, {
    orderId: initial.orderId + 1,
    updatedAt: orderChangedAt,
  });
  assert.ok(orderChanged);
  assert.equal(orderChanged.qrValidAfter?.toISOString(), orderChangedAt.toISOString());

  const other = displaySessionRecord({
    sessionId: "8f5a7c20-2b3d-4e5f-8a9b-0c1d2e3f4a5b",
    token: "8".repeat(64),
  });
  store.create(other);
  assert.throws(() =>
    store.rotateToken(
      initial.sessionId,
      other.token,
      new Date(FIXED_NOW.getTime() + 120_000),
      FIXED_NOW,
    ),
  );
  assert.equal(store.findByToken(initial.token)?.sessionId, initial.sessionId);
});

test("OpenAPI documents all customer display and receipt operations with security, statuses, and 405 Allow header", async (context) => {
  const base = await serve(createApp(), context);
  const document = await fetchOpenApiDocument(base);
  const sessionTemplate = "/api/v1/payments/display-sessions/{sessionId}";
  const receiptTemplate = "/api/v1/payments/{transactionId}/receipt";

  const staffOperations = [
    {
      method: "post",
      path: displaySessionsPath,
      statuses: ["201", "400", "401", "403", "404", "500"],
    },
    {
      method: "patch",
      path: sessionTemplate,
      statuses: ["200", "400", "401", "403", "404", "410", "500"],
    },
    {
      method: "post",
      path: `${sessionTemplate}/rotate`,
      statuses: ["200", "400", "401", "403", "404", "410", "500"],
    },
    {
      method: "post",
      path: `${sessionTemplate}/close`,
      statuses: ["200", "400", "401", "403", "404", "410", "500"],
    },
    {
      method: "post",
      path: receiptTemplate,
      statuses: ["201", "400", "401", "403", "404", "409", "500"],
    },
    {
      method: "get",
      path: receiptTemplate,
      statuses: ["200", "400", "401", "403", "404", "500"],
    },
    {
      method: "post",
      path: `${receiptTemplate}/reprint`,
      statuses: ["200", "400", "401", "403", "404", "500"],
    },
    {
      method: "post",
      path: `${receiptTemplate}/deliver`,
      statuses: ["200", "400", "401", "403", "404", "500", "502"],
    },
  ] as const;

  for (const { method, path, statuses } of staffOperations) {
    const operation = openApiStaffOnlyOperations(document, path, [method])[
      method
    ];
    assert.ok(operation, `${method.toUpperCase()} ${path}`);
    assertOperationResponses(operation, statuses, `${method.toUpperCase()} ${path}`);
    assert.match(operation.description ?? "", /sales\.manage/);
    assert.match(
      operation.responses["401"].description ?? "",
      /SESSION_REQUIRED/,
      `${method.toUpperCase()} ${path}`,
    );
  }

  const publicOperationPath = "/api/v1/public/display/{token}";
  const publicOperation = document.paths[publicOperationPath]?.get;
  assert.ok(publicOperation, `GET ${publicOperationPath}`);
  assert.deepEqual(publicOperation.security, []);
  assertOperationResponses(
    publicOperation,
    ["200", "400", "404", "405", "410", "429", "500"],
    `GET ${publicOperationPath}`,
  );
  const notAllowed = publicOperation.responses["405"];
  assert.ok(notAllowed, `GET ${publicOperationPath} 405`);
  assert.match(notAllowed.description ?? "", /METHOD_NOT_ALLOWED/);
  const allowHeader = (
    notAllowed as {
      headers?: {
        Allow?: {
          description?: string;
          schema?: { type?: string; example?: string };
        };
      };
    }
  ).headers?.Allow;
  assert.ok(allowHeader, `GET ${publicOperationPath} 405 Allow header`);
  assert.match(allowHeader.description ?? "", /Allowed HTTP methods/);
  assert.equal(allowHeader.schema?.type, "string");
  assert.equal(allowHeader.schema?.example, "GET, HEAD");
});

function orderRowFixture(id: number) {
  return {
    id,
    status: "OPEN" as const,
    serviceType: "DINE_IN" as const,
    createdAt: FIXED_NOW,
    updatedAt: FIXED_NOW,
    orderItems: [],
    eventSurcharges: [],
    roomRentals: [],
  };
}

function installDeferredOrderSnapshotStub(baseAuth: object) {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  let started!: () => void;
  const waitForStart = new Promise<void>((resolve) => {
    started = resolve;
  });
  installTransactionStub({
    ...baseAuth,
    order: {
      findUnique: async ({ where }: { where: { id: number } }) => {
        started();
        await gate;
        return orderRowFixture(where.id);
      },
    },
    paymentAllocation: { aggregate: async () => ({ _sum: { amount: 0 } }) },
    paymentTransaction: { findFirst: async () => null },
  });
  return { waitForStart, release };
}

async function awaitGateStart(
  waitForStart: Promise<void>,
  worker: Promise<unknown>,
  timeoutMs = 2_000,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error("Timed out waiting for snapshot gate.")),
      timeoutMs,
    );
  });
  const workerSettled = worker.then(
    () => {
      throw new Error("Worker resolved before reaching snapshot gate.");
    },
    (err: unknown) => {
      throw err;
    },
  );
  try {
    await Promise.race([waitForStart, workerSettled, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

test("concurrent close blocks in-flight display update and token rotation", async (context) => {
  context.after(disconnectDatabase);
  const store = createInMemoryDisplaySessionStore();
  const baseAuth = fakeAuthTx(staff(["sales.manage"])).tx;
  const deps = { store, now: () => FIXED_NOW };

  const updateGate = installDeferredOrderSnapshotStub(baseAuth);
  const first = store.create(displaySessionRecord());
  const updatePromise = updateDisplaySession(
    "staff-token",
    first.sessionId,
    { method: "BANK_TRANSFER" },
    deps,
  );
  try {
    await awaitGateStart(updateGate.waitForStart, updatePromise);
    await closeDisplaySession("staff-token", first.sessionId, deps);
  } finally {
    updateGate.release();
    await Promise.allSettled([updatePromise]);
  }
  await assert.rejects(updatePromise, {
    status: 410,
    code: PAYMENT_ERROR_CODES.DISPLAY_SESSION_CLOSED,
  });
  assert.equal(store.findById(first.sessionId)?.status, "CLOSED");
  assert.equal(store.findById(first.sessionId)?.method, "CASH");

  const rotateGate = installDeferredOrderSnapshotStub(baseAuth);
  const second = store.create(
    displaySessionRecord({
      sessionId: generateDisplaySessionId(),
      token: generateDisplaySessionToken(),
    }),
  );
  const originalToken = second.token;
  const rotatePromise = rotateDisplaySessionToken(
    "staff-token",
    second.sessionId,
    deps,
  );
  try {
    await awaitGateStart(rotateGate.waitForStart, rotatePromise);
    await closeDisplaySession("staff-token", second.sessionId, deps);
  } finally {
    rotateGate.release();
    await Promise.allSettled([rotatePromise]);
  }
  await assert.rejects(rotatePromise, {
    status: 410,
    code: PAYMENT_ERROR_CODES.DISPLAY_SESSION_CLOSED,
  });
  assert.equal(store.findById(second.sessionId)?.status, "CLOSED");
  assert.equal(store.findById(second.sessionId)?.token, originalToken);
});

test("display update and rotation re-sample clock after snapshot and retry on order drift", async (context) => {
  context.after(disconnectDatabase);
  const store = createInMemoryDisplaySessionStore();
  const baseAuth = fakeAuthTx(staff(["sales.manage"])).tx;
  let clock = FIXED_NOW;
  const deps = { store, now: () => clock };

  installTransactionStub({
    ...baseAuth,
    order: {
      findUnique: async ({ where }: { where: { id: number } }) => {
        clock = new Date(FIXED_NOW.getTime() + 61_000);
        return orderRowFixture(where.id);
      },
    },
    paymentAllocation: { aggregate: async () => ({ _sum: { amount: 0 } }) },
    paymentTransaction: { findFirst: async () => null },
  });
  const expiring = store.create(displaySessionRecord());
  await assert.rejects(
    rotateDisplaySessionToken("staff-token", expiring.sessionId, deps),
    { status: 410, code: PAYMENT_ERROR_CODES.DISPLAY_SESSION_EXPIRED },
  );

  clock = FIXED_NOW;
  const drifting = store.create(
    displaySessionRecord({
      sessionId: generateDisplaySessionId(),
      token: generateDisplaySessionToken(),
    }),
  );
  let firstLookup = true;
  installTransactionStub({
    ...baseAuth,
    order: {
      findUnique: async ({ where }: { where: { id: number } }) => {
        if (firstLookup) {
          firstLookup = false;
          store.update(drifting.sessionId, { orderId: 8, updatedAt: FIXED_NOW });
        }
        return orderRowFixture(where.id);
      },
    },
    paymentAllocation: { aggregate: async () => ({ _sum: { amount: 0 } }) },
    paymentTransaction: { findFirst: async () => null },
  });
  const rotated = await rotateDisplaySessionToken(
    "staff-token",
    drifting.sessionId,
    deps,
  );
  assert.equal(rotated.orderId, 8);
  assert.equal(rotated.projection.orderId, 8);
});

test("readReceipt serves persisted snapshot and deliverReceipt preserves post-dispatch claim state", async (context) => {
  context.after(disconnectDatabase);
  const baseAuth = fakeAuthTx(staff(["sales.manage"])).tx;
  const snapshot = {
    transactionCreatedAt: FIXED_NOW.toISOString(),
    payment: {
      method: "CASH" as const,
      cashTendered: 50_000,
      change: 5_000,
      transferContent: null,
      bankReference: null,
    },
    groups: {
      items: [
        {
          orderId: 7,
          orderCode: "ORD000007",
          allocatedAmount: 45_000,
          lines: [
            {
              orderItemId: 1,
              menuItemName: "Original Espresso",
              quantity: 1,
              unitPrice: 45_000,
              lineTotal: 45_000,
            },
          ],
        },
      ],
      surcharges: [],
      roomCharges: [],
      discounts: [],
    },
    totals: {
      itemsAmount: 45_000,
      surchargesAmount: 0,
      roomChargesAmount: 0,
      discountAmount: 0,
      transactionAmount: 45_000,
    },
  };

  let deliveryState: "NOT_DELIVERED" | "PENDING" | "DELIVERED" = "NOT_DELIVERED";
  let failAudit = false;
  const auditActions: string[] = [];
  installTransactionStub({
    ...baseAuth,
    paymentTransaction: {
      findUnique: async () => ({
        id: 91,
        kind: "COLLECTION",
        method: "CASH",
        status: "SUCCEEDED",
        amount: 45_000,
        cashTendered: 50_000,
        transferContent: null,
        bankReference: null,
        targetOrderId: 7,
        createdAt: FIXED_NOW,
        receipt: {
          id: 11,
          transactionId: 91,
          snapshot,
          originalDeliveryState: deliveryState,
          createdAt: FIXED_NOW,
        },
        paymentAllocations: [
          {
            id: 1,
            amount: 45_000,
            orderId: 7,
            eventSurchargeId: null,
            roomRentalId: null,
            order: {
              id: 7,
              orderItems: [
                {
                  id: 1,
                  quantity: 1,
                  cancelledQuantity: 0,
                  unitPrice: 45_000,
                  menuItem: { name: "Renamed Espresso" },
                },
                {
                  id: 2,
                  quantity: 1,
                  cancelledQuantity: 0,
                  unitPrice: 30_000,
                  menuItem: { name: "Later Appended Cake" },
                },
              ],
            },
            eventSurcharge: null,
            roomRental: null,
          },
        ],
      }),
    },
    receipt: {
      updateMany: async ({
        where,
        data,
      }: {
        where: { originalDeliveryState: "NOT_DELIVERED" | "PENDING" | "DELIVERED" };
        data: { originalDeliveryState: "NOT_DELIVERED" | "PENDING" | "DELIVERED" };
      }) => {
        if (deliveryState !== where.originalDeliveryState) return { count: 0 };
        deliveryState = data.originalDeliveryState;
        return { count: 1 };
      },
    },
    auditLog: {
      create: async ({ data }: { data: { action: string } }) => {
        if (failAudit) throw new Error("audit db outage");
        auditActions.push(data.action);
        return { id: BigInt(auditActions.length) };
      },
    },
  });

  const rendered = await readReceipt("staff-token", 91);
  assert.equal(rendered.groups.items[0]?.lines.length, 1);
  assert.equal(rendered.groups.items[0]?.lines[0]?.menuItemName, "Original Espresso");

  await assert.rejects(
    deliverReceipt(
      "staff-token",
      91,
      { channel: "EMAIL", recipient: "a@example.com" },
      {
        mailer: async () => {
          throw new Error("smtp down");
        },
      },
    ),
    { status: 502, code: PAYMENT_ERROR_CODES.RECEIPT_DELIVERY_FAILED },
  );
  assert.equal(deliveryState, "NOT_DELIVERED");

  failAudit = true;
  await assert.rejects(
    deliverReceipt(
      "staff-token",
      91,
      { channel: "EMAIL", recipient: "a@example.com" },
      { mailer: async () => undefined },
    ),
    /audit db outage/,
  );
  assert.equal(deliveryState, "PENDING");

  failAudit = false;
  const retry = await deliverReceipt(
    "staff-token",
    91,
    { channel: "EMAIL", recipient: "a@example.com" },
    { mailer: async () => undefined },
  );
  assert.equal(retry.receipt.copyKind, "COPY");
  assert.equal(deliveryState, "PENDING");
  assert.deepEqual(auditActions, ["RECEIPT_REPRINTED"]);
});
