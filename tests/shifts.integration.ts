import { randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import test from "node:test";
import mariadb from "mariadb";
import { createApp } from "../src/app.ts";
import { ApiError } from "../src/common/api-error.ts";
import { createDatabaseOptions } from "../src/database/connection-options.ts";
import { isMysqlLockConflict } from "../src/database/mysql-lock-conflict.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { transaction, type Transaction } from "../src/database/transaction.ts";
import { hashPassword } from "../src/modules/auth/auth-password.ts";
import { auditDetail } from "../src/modules/audit-logs/audit-logs.presenter.ts";
import { cashShiftMetrics } from "../src/modules/operational-metrics/cash-shift-metrics.ts";
import type { MetricIssue } from "../src/modules/operational-metrics/operational-metrics.schema.ts";
import {
  currentShiftOutput,
  handoverPreviewOutput,
  shiftCashMovementOutput,
  shiftCloseOutput,
  shiftDetailOutput,
  shiftHistoryOutput,
  shiftOutput,
  type ShiftCloseDto,
} from "../src/modules/shifts/shifts.schema.ts";
import { findOpenShift, requireOpenShift } from "../src/modules/shifts/shifts.public.ts";
import { serve } from "./support/http-fixture.ts";
import { withRollbackTrigger } from "./support/rollback-trigger.ts";
import { shiftsTestDatabaseUrl } from "./support/shifts-test-database.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
const target = shiftsTestDatabaseUrl(process.env.SHIFTS_TEST_DATABASE_URL);
process.env.DATABASE_URL = target;

type Database = ReturnType<typeof getPrisma>;

type DrawerGate = {
  acquired: Promise<void>;
  conflicted: Promise<void>;
  released: Promise<void>;
  acquire: () => void;
  conflict: () => void;
  release: () => void;
};

/** Signals for a writer that acquired the sentinel and one the server rejected. */
function createDrawerGate(): DrawerGate {
  let acquire = () => {};
  let conflict = () => {};
  let release = () => {};
  const acquired = new Promise<void>((resolve) => {
    acquire = resolve;
  });
  const conflicted = new Promise<void>((resolve) => {
    conflict = resolve;
  });
  const released = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { acquired, conflicted, released, acquire, conflict, release };
}

function isDrawerLockQuery(sql: string) {
  return sql.includes("cashier_shift_write_locks") && /\bFOR\s+UPDATE\b/i.test(sql);
}

/**
 * Park a writer after it genuinely acquired the sentinel row and report a
 * server-side rejection of a contending `FOR UPDATE NOWAIT` attempt. The
 * signal therefore proves real database contention, not an in-process race.
 */
function gatedDrawerTransaction(tx: Transaction, gate: DrawerGate): Transaction {
  return new Proxy(tx, {
    get(target, property, receiver) {
      if (property !== "$queryRaw") return Reflect.get(target, property, receiver);
      return async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (!isDrawerLockQuery(strings.join("?"))) {
          return target.$queryRaw(strings, ...values);
        }
        try {
          const rows = await target.$queryRaw(strings, ...values);
          gate.acquire();
          await gate.released;
          return rows;
        } catch (error) {
          gate.conflict();
          throw error;
        }
      };
    },
  });
}

async function withTransactionProxy<T>(
  db: Database,
  wrap: (tx: Transaction) => Transaction,
  run: () => Promise<T>,
): Promise<T> {
  const original = db.$transaction;
  db.$transaction = ((work: (tx: Transaction) => Promise<unknown>, options?: unknown) =>
    original.call(
      db,
      (tx: Transaction) => work(wrap(tx)),
      options as Parameters<typeof original>[1],
    )) as unknown as typeof db.$transaction;
  try {
    return await run();
  } finally {
    db.$transaction = original;
  }
}

function withGatedDrawer<T>(
  db: Database,
  gate: DrawerGate,
  run: () => Promise<T>,
): Promise<T> {
  return withTransactionProxy(db, (tx) => gatedDrawerTransaction(tx, gate), run);
}

/**
 * Wait for a coordination signal, but fail fast when the worker settles first
 * or never signals, so a failed worker reports its own error.
 */
function lockProbeTimeout(label: string) {
  return new Promise<never>((_resolve, reject) => {
    AbortSignal.timeout(5_000).addEventListener("abort", () =>
      reject(new Error(`${label} did not reach the drawer lock within 5000 ms`)),
    );
  });
}

async function awaitGateSignal(
  signal: Promise<void>,
  worker: Promise<Response>,
  label: string,
) {
  const settledEarly = worker.then(
    () => {
      throw new Error(`${label} finished before reaching the drawer lock`);
    },
    (error: unknown) => {
      throw error;
    },
  );
  await Promise.race([signal, settledEarly, lockProbeTimeout(label)]);
}

/**
 * Race two shift writes so the first request holds the sentinel while the second
 * is rejected by the server's `NOWAIT` check; only then release the first.
 */
async function raceConcurrentShiftWrites(
  db: Database,
  label: string,
  workers: readonly [() => Promise<Response>, () => Promise<Response>],
): Promise<[Response, Response]> {
  const gate = createDrawerGate();
  const started: Promise<Response>[] = [];
  try {
    await withGatedDrawer(db, gate, async () => {
      started.push(workers[0]());
      await awaitGateSignal(gate.acquired, started[0], `first ${label}`);
      started.push(workers[1]());
      await awaitGateSignal(gate.conflicted, started[1], `second ${label}`);
      gate.release();
    });
    return await Promise.all([started[0], started[1]]);
  } finally {
    gate.release();
    await Promise.allSettled(started);
  }
}

async function login(base: string, identifier: string, password: string) {
  const response = await fetch(base + "/api/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ identifier, password }),
  });
  assert.equal(response.status, 200);
  return response.headers.get("set-cookie")!.split(";")[0];
}

const placeholderRevision = "0".repeat(64);

async function reviewedRevision(base: string, cookie: string, path: string) {
  const preview = await getWithCookie(base, path, cookie);
  if (!preview.ok) {
    await preview.body?.cancel();
    return placeholderRevision;
  }
  return (await preview.json()).revision ?? placeholderRevision;
}

async function openShiftRequest(base: string, cookie: string, body: Record<string, unknown> = {}) {
  const revision = body.revision ?? await reviewedRevision(base, cookie, "/api/v1/shifts/handover-preview");
  return fetch(base + "/api/v1/shifts/open", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ...body, revision }),
  });
}

async function movementRequest(base: string, cookie: string, body: Record<string, unknown>) {
  let shiftId = body.shiftId;
  if (shiftId === undefined) {
    const current = await getWithCookie(base, "/api/v1/shifts/current", cookie);
    if (current.ok) {
      shiftId = (await current.json()).shift.id;
    } else {
      await current.body?.cancel();
      shiftId = 1;
    }
  }
  return fetch(base + "/api/v1/shifts/current/cash-movements", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ requestId: randomUUID(), ...body, shiftId }),
  });
}

async function closeShiftRequest(
  base: string,
  cookie: string,
  shiftId: number,
  body: Record<string, unknown>,
) {
  const revision = body.revision ?? await reviewedRevision(base, cookie, "/api/v1/shifts/current");
  return fetch(base + "/api/v1/shifts/" + shiftId + "/close", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify({ ...body, revision }),
  });
}

function getWithCookie(base: string, path: string, cookie: string) {
  return fetch(base + path, { headers: { cookie } });
}

async function readJson(response: Response, status: number) {
  if (response.status !== status) {
    assert.fail(
      `Expected HTTP ${status}, received ${response.status}: ${await response.text()}`,
    );
  }
  return response.json();
}

/** Assert every GET path rejects the caller with 403 FORBIDDEN. */
async function expectForbiddenGets(
  base: string,
  cookie: string,
  paths: readonly string[],
): Promise<void> {
  await Promise.all(
    paths.map(async (path) => {
      const denied = await getWithCookie(base, path, cookie);
      assert.equal(denied.status, 403, path);
      assert.equal((await denied.json()).error.code, "FORBIDDEN", path);
    }),
  );
}

/** Read the open shift with live expected cash and pending work. */
async function readCurrentShiftOrFail(base: string, cookie: string) {
  return currentShiftOutput.parse(
    await readJson(await getWithCookie(base, "/api/v1/shifts/current", cookie), 200),
  );
}

/** Open the drawer and parse the 201 body, or fail with the server response. */
async function openShiftOrFail(base: string, cookie: string, body?: Record<string, unknown>) {
  return shiftOutput.parse(await readJson(await openShiftRequest(base, cookie, body), 201));
}

/** Close the addressed shift and parse the 200 body, or fail with the response. */
async function closeShiftOrFail(
  base: string,
  cookie: string,
  shiftId: number,
  body: Record<string, unknown>,
) {
  return shiftCloseOutput.parse(
    await readJson(await closeShiftRequest(base, cookie, shiftId, body), 200),
  );
}

/** One page of shift history, or a failure carrying the server response. */
async function listShiftHistoryOrFail(base: string, cookie: string, query = "") {
  const path = query.length === 0 ? "/api/v1/shifts" : `/api/v1/shifts?${query}`;
  return shiftHistoryOutput.parse(
    await readJson(await getWithCookie(base, path, cookie), 200),
  );
}

/** One shift's reconciliation detail, or a failure carrying the response. */
async function readShiftDetailOrFail(base: string, cookie: string, shiftId: number) {
  return shiftDetailOutput.parse(
    await readJson(await getWithCookie(base, `/api/v1/shifts/${shiftId}`, cookie), 200),
  );
}

function cashCollection(
  db: Database,
  shiftId: number,
  amount: number,
  status: "SUCCEEDED" | "PENDING" | "RECONCILIATION_REQUIRED" = "SUCCEEDED",
) {
  return db.paymentTransaction.create({
    data: {
      receivedInShiftId: shiftId,
      kind: "COLLECTION",
      method: "CASH",
      amount,
      status,
      cashTendered: amount,
    },
  });
}

function bankCollection(
  db: Database,
  shiftId: number,
  amount: number,
  bankReference: string,
) {
  return db.paymentTransaction.create({
    data: {
      receivedInShiftId: shiftId,
      kind: "COLLECTION",
      method: "BANK_TRANSFER",
      amount,
      status: "SUCCEEDED",
      bankReference,
    },
  });
}

function refundTransaction(
  db: Database,
  shiftId: number,
  amount: number,
  method: "CASH" | "BANK_TRANSFER",
) {
  return db.paymentTransaction.create({
    data: {
      receivedInShiftId: shiftId,
      kind: "REFUND",
      method,
      amount,
      status: "SUCCEEDED",
    },
  });
}

function requireOpenShiftInTransaction() {
  return transaction((tx) => requireOpenShift(tx));
}

/** Records a close must leave untouched, compared before and after the close. */
async function handoverRecordsState(db: Database) {
  const [orders, roomRentals, refundRequests, paymentTransactions] = await Promise.all([
    db.order.findMany({
      select: { id: true, status: true, totalAmount: true },
      orderBy: { id: "asc" },
    }),
    db.roomRental.findMany({
      select: { id: true, checkedOutAt: true, amount: true },
      orderBy: { id: "asc" },
    }),
    db.refundRequest.findMany({
      select: { id: true, status: true },
      orderBy: { id: "asc" },
    }),
    db.paymentTransaction.findMany({
      select: { id: true, status: true, amount: true, receivedInShiftId: true },
      orderBy: { id: "asc" },
    }),
  ]);
  return { orders, roomRentals, refundRequests, paymentTransactions };
}

/** Audit filter for the close evidence recorded against one shift. */
function shiftClosedAuditFilter(shiftId: number) {
  return {
    action: "SHIFT_CLOSED",
    entityKey: { path: "$.id", equals: shiftId },
  } as const;
}

function countShiftClosedAudits(db: Database, shiftId: number) {
  return db.auditLog.count({ where: shiftClosedAuditFilter(shiftId) });
}

/** A failed close leaves no reconciliation and no close evidence behind. */
async function assertShiftStillOpen(db: Database, shiftId: number) {
  const row = await db.cashierShift.findUniqueOrThrow({ where: { id: shiftId } });
  assert.equal(row.closedAt, null);
  assert.equal(row.countedCash, null);
  assert.equal(row.explanation, null);
  assert.equal(await countShiftClosedAudits(db, shiftId), 0);
}

/** Signal when a close transaction reaches its shift-row `FOR UPDATE` query. */
function isShiftRowLockQuery(sql: string) {
  return (
    /from\s+cashier_shifts\b/i.test(sql) &&
    /\bfor\s+update\b/i.test(sql) &&
    !/\bnowait\b/i.test(sql)
  );
}

function shiftRowLockProxy(tx: Transaction, onReach: () => void): Transaction {
  return new Proxy(tx, {
    get(target, property, receiver) {
      if (property !== "$queryRaw") return Reflect.get(target, property, receiver);
      return (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (isShiftRowLockQuery(strings.join("?"))) onReach();
        return target.$queryRaw(strings, ...values);
      };
    },
  });
}

function withShiftRowLockSignal<T>(
  db: Database,
  onReach: () => void,
  run: () => Promise<T>,
): Promise<T> {
  return withTransactionProxy(db, (tx) => shiftRowLockProxy(tx, onReach), run);
}

/** Structured `SHIFT_CLOSED` details, read as a plain object for field assertions. */
function auditDetailsObject(details: unknown) {
  return details as Record<string, unknown>;
}

test("cashier shift open chains the drawer handover without moving prior money", async (context) => {
  const testStart = Date.now();
  const db = getPrisma();
  context.after(disconnectDatabase);
  assert.equal(
    await db.employee.count(),
    0,
    "Integration target must be freshly migrated and empty",
  );
  assert.equal(await db.cashierShift.count(), 0);
  assert.equal(await db.shiftCashMovement.count(), 0);
  const sentinel = await db.$queryRaw<{ id: number }[]>`
    SELECT id FROM cashier_shift_write_locks ORDER BY id
  `;
  assert.deepEqual(sentinel.map((row) => row.id), [1]);

  const salesPermission = await db.permission.create({ data: { code: "sales.manage" } });
  const salesRole = await db.role.create({
    data: {
      name: "SALES_STAFF",
      rolePermissions: { create: { permissionId: salesPermission.id } },
    },
  });
  const eventRole = await db.role.create({ data: { name: "EVENT_STAFF" } });
  // ADMIN holds no sales.manage grant: the till has no implicit role bypass.
  const adminRole = await db.role.create({ data: { name: "ADMIN" } });
  const password = "test-shifts-123";
  const passwordHash = await hashPassword(password);
  const [firstCashier, secondCashier, eventStaff, admin] = await Promise.all(
    [
      ["shifts-sales-1", salesRole.id],
      ["shifts-sales-2", salesRole.id],
      ["shifts-event", eventRole.id],
      ["shifts-admin", adminRole.id],
    ].map(([username, roleId]) =>
      db.employee.create({
        data: {
          username: String(username),
          fullName: String(username),
          email: `${username}@example.test`,
          passwordHash,
          status: "ACTIVE",
          employeeRoles: { create: { roleId: Number(roleId) } },
        },
      }),
    ),
  );

  const base = await serve(createApp(), context);
  const [firstCookie, secondCookie, eventCookie, adminCookie] = await Promise.all([
    login(base, firstCashier.username, password),
    login(base, secondCashier.username, password),
    login(base, eventStaff.username, password),
    login(base, admin.username, password),
  ]);

  await context.test("the public seam reports no open shift before the first open", async () => {
    assert.equal(await transaction((tx) => findOpenShift(tx)), null);
    await assert.rejects(
      () => transaction((tx) => requireOpenShift(tx)),
      (error: unknown) =>
        error instanceof ApiError && error.status === 409 && error.code === "SHIFT_NOT_OPEN",
    );

    const missing = await readJson(
      await getWithCookie(base, "/api/v1/shifts/current", firstCookie),
      409,
    );
    assert.equal(missing.error.code, "SHIFT_NOT_OPEN");

    const preview = handoverPreviewOutput.parse(
      await readJson(
        await getWithCookie(base, "/api/v1/shifts/handover-preview", firstCookie),
        200,
      ),
    );
    assert.equal(preview.shiftOpen, false);
    assert.equal(preview.currentShift, null);
    assert.equal(preview.previousClosedShift, null);
    assert.equal(preview.previousCountedCash, 0);
    assert.equal(preview.preservedHandover, null);
    assert.deepEqual(preview.pendingHandover, {
      orders: [],
      roomRentals: [],
      refundRequests: [],
      reconciliationTransactions: [],
      pendingQrTransactions: [],
    });
  });

  await context.test(
    "staff without sales.manage are forbidden and no drawer opens",
    async () => {
      const denied = await Promise.all(
        [eventCookie, adminCookie].map((cookie) =>
          openShiftRequest(base, cookie, {}).then((response) => readJson(response, 403)),
        ),
      );
      for (const body of denied) assert.equal(body.error.code, "FORBIDDEN");
      assert.equal(await db.cashierShift.count(), 0);
    },
  );

  await context.test(
    "two concurrent first-shift opens create exactly one drawer",
    async () => {
      const responses = await raceConcurrentShiftWrites(db, "open", [
        () => openShiftRequest(base, firstCookie, { openingCashAdjustment: 50_000 }),
        () => openShiftRequest(base, secondCookie, { openingCashAdjustment: 70_000 }),
      ]);
      assert.deepEqual(
        responses.map(({ status }) => status),
        [201, 409],
      );
      const loser = await responses[1].json();
      assert.equal(loser.error.code, "SHIFT_ALREADY_OPEN");

      const created = shiftOutput.parse(await responses[0].json());
      assert.equal(created.previousShiftId, null);
      assert.equal(created.employeeId, firstCashier.id);
      assert.equal(created.openingCashAdjustment, 50_000);
      assert.equal(created.openingBalance, 50_000);
      assert.equal(created.closedAt, null);
      assert.equal(created.countedCash, null);
      assert.equal(typeof created.openedAt, "string");

      assert.equal(await db.cashierShift.count(), 1);
      assert.equal(await db.cashierShift.count({ where: { closedAt: null } }), 1);
      assert.equal(await db.shiftCashMovement.count(), 0, "opening records no drawer movement row");

      const openedAudit = await db.auditLog.findMany({
        where: {
          action: "SHIFT_OPENED",
          entityType: "CashierShift",
          entityKey: { path: "$.id", equals: created.id },
        },
        include: { employee: { select: { id: true, fullName: true } } },
      });
      assert.equal(openedAudit.length, 1);
      assert.equal(openedAudit[0].employeeId, firstCashier.id);
      const audited = { openingBalance: 50_000, openingCashAdjustment: 50_000 };
      assert.deepEqual(auditDetail(openedAudit[0]).details, audited);
      const accepted = handoverPreviewOutput.parse(await readJson(
        await getWithCookie(base, "/api/v1/shifts/handover-preview", firstCookie), 200,
      )).acceptedHandover;
      assert.equal(accepted?.sourceShiftId, null);
      assert.equal(accepted?.receivingShiftId, created.id);
    },
  );

  const firstShift = await db.cashierShift.findFirstOrThrow({ where: { closedAt: null } });
  const closedAt = new Date(testStart - 4 * 3_600_000);
  await db.cashierShift.update({
    where: { id: firstShift.id },
    data: { closedAt, countedCash: 130_000 },
  });
  const priorOrder = await db.order.create({
    data: { createdInShiftId: firstShift.id, serviceType: "TAKEAWAY", status: "PAID", totalAmount: 130_000 },
  });
  const priorTransaction = await db.paymentTransaction.create({
    data: {
      receivedInShiftId: firstShift.id,
      kind: "COLLECTION",
      method: "CASH",
      amount: 130_000,
      status: "SUCCEEDED",
      cashTendered: 130_000,
    },
  });

  await context.test(
    "the chained shift starts from the previous counted cash plus the adjustment",
    async () => {
      const created = shiftOutput.parse(
        await readJson(await openShiftRequest(base, secondCookie, {}), 201),
      );
      assert.equal(created.previousShiftId, firstShift.id);
      assert.equal(created.employeeId, secondCashier.id);
      assert.equal(created.openingCashAdjustment, 0);
      assert.equal(created.openingBalance, 130_000);

      const open = await requireOpenShiftInTransaction();
      assert.equal(open.id, created.id);

      const order = await db.order.findUniqueOrThrow({ where: { id: priorOrder.id } });
      const received = await db.paymentTransaction.findUniqueOrThrow({
        where: { id: priorTransaction.id },
      });
      assert.equal(order.createdInShiftId, firstShift.id);
      assert.equal(received.receivedInShiftId, firstShift.id);
      assert.equal(await db.order.count(), 1);
      assert.equal(await db.paymentTransaction.count(), 1);
      assert.equal(await db.shiftCashMovement.count(), 0);
    },
  );

  await context.test("a second open while a shift is open is rejected", async () => {
    const rejected = await readJson(
      await openShiftRequest(base, firstCookie, { openingCashAdjustment: 10_000 }),
      409,
    );
    assert.equal(rejected.error.code, "SHIFT_ALREADY_OPEN");
    assert.equal(await db.cashierShift.count(), 2);
  });

  await context.test(
    "two concurrent chained opens create exactly one successor and keep prior collections",
    async () => {
      const secondShift = await db.cashierShift.findFirstOrThrow({ where: { closedAt: null } });
      await db.cashierShift.update({
        where: { id: secondShift.id },
        data: { closedAt: new Date(testStart - 3 * 3_600_000), countedCash: 200_000 },
      });

      const responses = await raceConcurrentShiftWrites(db, "open", [
        () => openShiftRequest(base, firstCookie, { openingCashAdjustment: 0 }),
        () => openShiftRequest(base, secondCookie, { openingCashAdjustment: 25_000 }),
      ]);
      assert.deepEqual(
        responses.map(({ status }) => status),
        [201, 409],
      );
      assert.equal((await responses[1].json()).error.code, "SHIFT_ALREADY_OPEN");

      const created = shiftOutput.parse(await responses[0].json());
      assert.equal(created.previousShiftId, secondShift.id);
      assert.equal(created.employeeId, firstCashier.id);
      assert.equal(created.openingBalance, 200_000);

      assert.equal(await db.cashierShift.count(), 3);
      assert.equal(await db.cashierShift.count({ where: { closedAt: null } }), 1);
      assert.equal(await db.order.count({ where: { createdInShiftId: created.id } }), 0);
      assert.equal(
        await db.paymentTransaction.count({ where: { receivedInShiftId: created.id } }),
        0,
      );
      const order = await db.order.findUniqueOrThrow({ where: { id: priorOrder.id } });
      assert.equal(order.createdInShiftId, firstShift.id);
      assert.equal(await db.shiftCashMovement.count(), 0);

      const open = await requireOpenShiftInTransaction();
      assert.equal(open.id, created.id);
      assert.equal(open.previousShiftId, secondShift.id);
    },
  );

  const drawerShift = await db.cashierShift.findFirstOrThrow({ where: { closedAt: null } });
  const orderCountBeforeMovements = await db.order.count();
  const transactionCountBeforeMovements = await db.paymentTransaction.count();

  await context.test(
    "staff with sales.manage record CASH_IN and CASH_OUT drawer movements with audit evidence",
    async () => {
      const cashIn = shiftCashMovementOutput.parse(
        await readJson(
          await movementRequest(base, firstCookie, {
            kind: "CASH_IN",
            amount: 30_000,
            reason: "  Change float  ",
          }),
          201,
        ),
      );
      assert.equal(cashIn.shiftId, drawerShift.id);
      assert.equal(cashIn.kind, "CASH_IN");
      assert.equal(cashIn.amount, 30_000);
      assert.equal(cashIn.reason, "Change float");
      assert.equal(cashIn.employeeId, firstCashier.id);

      const cashOut = shiftCashMovementOutput.parse(
        await readJson(
          await movementRequest(base, secondCookie, {
            kind: "CASH_OUT",
            amount: 10_000,
            reason: "Supplier tip payout",
          }),
          201,
        ),
      );
      assert.equal(cashOut.shiftId, drawerShift.id);
      assert.equal(cashOut.kind, "CASH_OUT");
      assert.equal(cashOut.amount, 10_000);
      assert.equal(cashOut.employeeId, secondCashier.id);

      assert.equal(await db.shiftCashMovement.count({ where: { shiftId: drawerShift.id } }), 2);
      const movementAudits = await db.auditLog.findMany({
        where: {
          action: "SHIFT_CASH_MOVEMENT_RECORDED",
          entityType: "CashierShift",
          entityKey: { path: "$.id", equals: drawerShift.id },
        },
        orderBy: { id: "asc" },
      });
      assert.deepEqual(
        movementAudits.map((row) => row.details),
        [
          { kind: "CASH_IN", amount: 30_000, reason: "Change float" },
          { kind: "CASH_OUT", amount: 10_000, reason: "Supplier tip payout" },
        ],
      );
      assert.deepEqual(
        movementAudits.map((row) => row.employeeId),
        [firstCashier.id, secondCashier.id],
      );
      assert.equal(await db.order.count(), orderCountBeforeMovements);
      assert.equal(await db.paymentTransaction.count(), transactionCountBeforeMovements);
    },
  );

  await context.test(
    "staff without sales.manage cannot move, read, or preview the drawer",
    async () => {
      await Promise.all(
        [eventCookie, adminCookie].map(async (cookie) => {
          const denyMovement = await movementRequest(base, cookie, {
            kind: "CASH_IN",
            amount: 1_000,
            reason: "Not allowed",
          });
          assert.equal(denyMovement.status, 403);
          assert.equal((await denyMovement.json()).error.code, "FORBIDDEN");
          await expectForbiddenGets(base, cookie, [
            "/api/v1/shifts/current",
            "/api/v1/shifts/handover-preview",
          ]);
        }),
      );
      assert.equal(await db.shiftCashMovement.count({ where: { shiftId: drawerShift.id } }), 2);
    },
  );

  const studyRoom = await db.studyRoom.create({
    data: {
      code: "SH1",
      name: "Studio One",
      capacity: 4,
      hourlyRate: 60_000,
      minimumDurationMinutes: 60,
      status: "ACTIVE",
    },
  });
  const activeRental = await db.roomRental.create({
    data: {
      roomId: studyRoom.id,
      contactName: "Lan",
      phone: "0900000000",
      guestCount: 2,
      checkedInAt: new Date("2026-12-17T18:00:00.000Z"),
      hourlyRate: 60_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
      amount: 40_000,
      expectedCheckoutAt: new Date("2026-12-17T20:00:00.000Z"),
    },
  });
  const openOrder = await db.order.create({
    data: {
      createdInShiftId: drawerShift.id,
      serviceType: "TAKEAWAY",
      status: "OPEN",
      totalAmount: 100_000,
    },
  });
  const orderCashCollection = await cashCollection(db, drawerShift.id, 60_000);
  const orderCashAllocation = await db.paymentAllocation.create({
    data: { transactionId: orderCashCollection.id, orderId: openOrder.id, amount: 60_000 },
  });
  const orderBankCollection = await bankCollection(
    db,
    drawerShift.id,
    15_000,
    "BANK-SHIFT-1",
  );
  await db.paymentAllocation.create({
    data: { transactionId: orderBankCollection.id, orderId: openOrder.id, amount: 15_000 },
  });
  const orderPendingCollection = await cashCollection(db, drawerShift.id, 5_000, "PENDING");
  await db.paymentAllocation.create({
    data: { transactionId: orderPendingCollection.id, orderId: openOrder.id, amount: 5_000 },
  });
  await refundTransaction(db, drawerShift.id, 5_000, "CASH");
  await refundTransaction(db, drawerShift.id, 2_000, "BANK_TRANSFER");
  const reconciliation = await cashCollection(
    db,
    drawerShift.id,
    70_000,
    "RECONCILIATION_REQUIRED",
  );
  const rentalCollection = await cashCollection(db, drawerShift.id, 10_000);
  await db.paymentAllocation.create({
    data: {
      transactionId: rentalCollection.id,
      roomRentalId: activeRental.id,
      amount: 10_000,
    },
  });
  const refundStatuses = ["PENDING_APPROVAL", "APPROVED", "FAILED", "COMPLETED", "REJECTED"] as const;
  const refundRequests = await Promise.all(
    refundStatuses.map((status, index) =>
      db.refundRequest.create({
        data: {
          allocationId: orderCashAllocation.id,
          amount: 4_000 - index * 500,
          reason: `Refund ${status}`,
          status,
        },
      }),
    ),
  );
  const unresolvedStatuses = new Set<string>(["PENDING_APPROVAL", "APPROVED", "FAILED"]);
  const unresolvedRefunds = refundRequests
    .filter((row) => unresolvedStatuses.has(row.status))
    .sort((left, right) => left.id - right.id);
  const unresolvedRefundIds = unresolvedRefunds.map((row) => row.id);

  await context.test(
    "the current shift reports exact expected cash and separates bank transfers and unresolved work",
    async () => {
      const current = currentShiftOutput.parse(
        await readJson(
          await getWithCookie(base, "/api/v1/shifts/current", firstCookie),
          200,
        ),
      );

      assert.equal(current.shift.id, drawerShift.id);
      assert.equal(current.shift.openingBalance, 200_000);
      assert.equal(current.expectedCash, 355_000);
      assert.deepEqual(current.cash.cashCollections, { count: 3, total: 140_000 });
      assert.deepEqual(current.cash.cashReconciliationRequired, { count: 1, total: 70_000 });
      assert.deepEqual(current.cash.cashRefunds, { count: 1, total: 5_000 });
      assert.deepEqual(current.cash.bankTransferCollections, { count: 1, total: 15_000 });
      assert.deepEqual(current.cash.bankTransferRefunds, { count: 1, total: 2_000 });
      assert.deepEqual(current.cash.cashIn, { count: 1, total: 30_000 });
      assert.deepEqual(current.cash.cashOut, { count: 1, total: 10_000 });
      assert.deepEqual(
        current.cash.movements.map((movement) => movement.kind),
        ["CASH_IN", "CASH_OUT"],
      );

      assert.deepEqual(current.pendingHandover.orders, [
        {
          id: openOrder.id,
          serviceType: "TAKEAWAY",
          status: "OPEN",
          remainingPrepUnits: 0,
          totalAmount: 100_000,
          collectedAmount: 72_500,
          remainingAmount: 27_500,
          createdAt: openOrder.createdAt.toISOString(),
        },
      ]);
      assert.deepEqual(current.pendingHandover.roomRentals, [
        {
          id: activeRental.id,
          roomId: studyRoom.id,
          roomBookingId: null,
          contactName: "Lan",
          checkedInAt: activeRental.checkedInAt.toISOString(),
          expectedCheckoutAt: activeRental.expectedCheckoutAt.toISOString(),
          totalAmount: 40_000,
          collectedAmount: 10_000,
          remainingAmount: 30_000,
        },
      ]);
      assert.deepEqual(
        current.pendingHandover.refundRequests.map((request) => ({
          id: request.id,
          status: request.status,
        })),
        unresolvedRefunds.map((row) => ({ id: row.id, status: row.status })),
      );
      assert.deepEqual(
        current.pendingHandover.reconciliationTransactions.map((transaction) => ({
          id: transaction.id,
          status: transaction.status,
          amount: transaction.amount,
        })),
        [
          {
            id: reconciliation.id,
            status: "RECONCILIATION_REQUIRED",
            amount: 70_000,
          },
        ],
      );

      assert.equal(
        (await db.order.findUniqueOrThrow({ where: { id: openOrder.id } })).status,
        "OPEN",
      );
      assert.equal(
        (await db.roomRental.findUniqueOrThrow({ where: { id: activeRental.id } })).checkedOutAt,
        null,
      );
      assert.deepEqual(
        (
          await db.refundRequest.findMany({
            where: { id: { in: unresolvedRefundIds } },
            orderBy: { id: "asc" },
            select: { status: true },
          })
        ).map((row) => row.status),
        unresolvedRefunds.map((row) => row.status),
      );
      assert.equal(
        (await db.paymentTransaction.findUniqueOrThrow({ where: { id: reconciliation.id } }))
          .status,
        "RECONCILIATION_REQUIRED",
      );
    },
  );

  await context.test(
    "the handover preview combines the previous close with live work and mutates nothing",
    async () => {
      const live = currentShiftOutput.parse(
        await readJson(
          await getWithCookie(base, "/api/v1/shifts/current", firstCookie),
          200,
        ),
      );
      const preview = handoverPreviewOutput.parse(
        await readJson(
          await getWithCookie(base, "/api/v1/shifts/handover-preview", secondCookie),
          200,
        ),
      );
      assert.equal(preview.shiftOpen, true);
      assert.equal(preview.currentShift?.id, drawerShift.id);
      assert.equal(preview.previousClosedShift?.id, drawerShift.previousShiftId);
      assert.equal(preview.previousCountedCash, 200_000);
      assert.equal(preview.preservedHandover, null);
      assert.deepEqual(preview.pendingHandover, live.pendingHandover);

      await db.auditLog.create({
        data: {
          action: "SHIFT_CLOSED",
          entityType: "CashierShift",
          entityKey: { id: drawerShift.previousShiftId },
          details: {
            expectedCash: 200_000,
            cashCollections: { count: 2, total: 35_000 },
            countedCash: 200_000,
            difference: 0,
            handover: live.pendingHandover,
          },
        },
      });
      const preserved = handoverPreviewOutput.parse(
        await readJson(
          await getWithCookie(base, "/api/v1/shifts/handover-preview", firstCookie),
          200,
        ),
      );
      assert.deepEqual(preserved.preservedHandover, live.pendingHandover);

      assert.deepEqual(
        (await db.order.findUniqueOrThrow({ where: { id: openOrder.id } })).status,
        "OPEN",
      );
      assert.equal(
        (await db.roomRental.findUniqueOrThrow({ where: { id: activeRental.id } })).checkedOutAt,
        null,
      );
      assert.equal(
        (await db.paymentTransaction.findUniqueOrThrow({ where: { id: orderPendingCollection.id } }))
          .status,
        "PENDING",
      );
    },
  );

  await db.cashierShift.update({
    where: { id: drawerShift.id },
    data: { closedAt: new Date(testStart - 2 * 3_600_000), countedCash: 285_000 },
  });

  await context.test(
    "closing the drawer makes movements and the current shift require a new shift",
    async () => {
      const missing = await readJson(
        await getWithCookie(base, "/api/v1/shifts/current", firstCookie),
        409,
      );
      assert.equal(missing.error.code, "SHIFT_NOT_OPEN");

      const refused = await readJson(
        await movementRequest(base, firstCookie, {
          kind: "CASH_OUT",
          amount: 1_000,
          reason: "After close",
        }),
        409,
      );
      assert.equal(refused.error.code, "SHIFT_NOT_OPEN");
      assert.equal(await db.shiftCashMovement.count({ where: { shiftId: drawerShift.id } }), 2);

      const preview = handoverPreviewOutput.parse(
        await readJson(
          await getWithCookie(base, "/api/v1/shifts/handover-preview", firstCookie),
          200,
        ),
      );
      assert.equal(preview.shiftOpen, false);
      assert.equal(preview.currentShift, null);
      assert.equal(preview.previousClosedShift?.id, drawerShift.id);
      assert.equal(preview.previousCountedCash, 285_000);
      assert.equal(preview.preservedHandover, null);
      assert.equal(preview.pendingHandover.orders.length, 1);
      assert.equal(preview.pendingHandover.roomRentals.length, 1);
      assert.equal(preview.pendingHandover.refundRequests.length, 3);
      assert.equal(preview.pendingHandover.reconciliationTransactions.length, 1);
    },
  );

  await context.test("handover includes paid work and pending QR collections until resolved", async () => {
    const category = await db.menuCategory.create({ data: { name: "Handover menu" } });
    const menuItem = await db.menuItem.create({
      data: { categoryId: category.id, name: "Handover drink", unitPrice: 25_000, status: "AVAILABLE" },
    });
    const paid = await db.order.create({
      data: {
        createdInShiftId: drawerShift.id,
        serviceType: "TAKEAWAY",
        status: "PAID",
        totalAmount: 50_000,
      },
    });
    const item = await db.orderItem.create({
      data: { orderId: paid.id, menuItemId: menuItem.id, quantity: 2, preparedQuantity: 1, unitPrice: 25_000 },
    });
    const qr = await db.paymentTransaction.create({
      data: {
        receivedInShiftId: drawerShift.id,
        kind: "COLLECTION",
        method: "BANK_TRANSFER",
        status: "PENDING",
        amount: 50_000,
      },
    });
    const preview = async () => handoverPreviewOutput.parse(
      await readJson(await getWithCookie(base, "/api/v1/shifts/handover-preview", firstCookie), 200),
    );
    try {
      const before = (await preview()).pendingHandover;
      const pendingOrder = before.orders.find((order) => order.id === paid.id);
      assert.equal(pendingOrder?.status, "PAID");
      assert.equal(pendingOrder?.remainingPrepUnits, 1);
      assert.equal(before.pendingQrTransactions.find((payment) => payment.id === qr.id)?.status, "PENDING");
      await db.orderItem.update({ where: { id: item.id }, data: { preparedQuantity: 2 } });
      await db.paymentTransaction.update({ where: { id: qr.id }, data: { status: "SUCCEEDED" } });
      const after = (await preview()).pendingHandover;
      assert.ok(after.orders.every((order) => order.id !== paid.id));
      assert.ok(after.pendingQrTransactions.every((payment) => payment.id !== qr.id));
    } finally {
      await db.paymentTransaction.delete({ where: { id: qr.id } });
      await db.orderItem.delete({ where: { id: item.id } });
      await db.order.delete({ where: { id: paid.id } });
    }
  });

  // --- 5. Close, cash reconciliation, handover persistence, and isolation ---

  const closeFixturesShift = await openShiftOrFail(base, firstCookie, {
    openingCashAdjustment: 5_000,
  });
  const closeShiftId = closeFixturesShift.id;
  const unratedRental = await db.roomRental.create({
    data: {
      roomId: studyRoom.id,
      contactName: "Em",
      phone: "0900000001",
      guestCount: 1,
      checkedInAt: new Date("2026-12-17T14:00:00.000Z"),
      hourlyRate: 60_000,
      minimumDurationMinutes: 60,
      roundingMinutes: 15,
      expectedCheckoutAt: new Date("2026-12-17T16:00:00.000Z"),
    },
  });

  await context.test(
    "the closing drawer records movements and mixed payments into live expected cash",
    async () => {
      assert.equal(closeFixturesShift.previousShiftId, drawerShift.id);
      assert.equal(closeFixturesShift.openingBalance, 290_000);

      const movements = await Promise.all([
        movementRequest(base, firstCookie, {
          kind: "CASH_IN",
          amount: 20_000,
          reason: "Float top-up",
        }),
        movementRequest(base, secondCookie, {
          kind: "CASH_OUT",
          amount: 7_000,
          reason: "Ice purchase",
        }),
      ]);
      assert.deepEqual(
        movements.map(({ status }) => status),
        [201, 201],
      );
      await cashCollection(db, closeFixturesShift.id, 50_000);
      await bankCollection(db, closeFixturesShift.id, 25_000, "BANK-CLOSE-1");
      await refundTransaction(db, closeFixturesShift.id, 9_000, "CASH");
      await cashCollection(db, closeFixturesShift.id, 3_000, "PENDING");

      const current = await readCurrentShiftOrFail(base, firstCookie);
      assert.equal(current.expectedCash, 344_000);
      assert.deepEqual(current.cash.cashIn, { count: 1, total: 20_000 });
      assert.deepEqual(current.cash.cashOut, { count: 1, total: 7_000 });
      assert.deepEqual(current.cash.bankTransferCollections, { count: 1, total: 25_000 });
    },
  );

  await context.test(
    "a non-zero difference without an explanation is rejected and writes nothing",
    async () => {
      const omitted = await readJson(
        await closeShiftRequest(base, firstCookie, closeShiftId, { countedCash: 340_000 }),
        400,
      );
      assert.equal(omitted.error.code, "INVALID_INPUT");

      const blank = await readJson(
        await closeShiftRequest(base, firstCookie, closeShiftId, {
          countedCash: 340_000,
          explanation: "   ",
        }),
        400,
      );
      assert.equal(blank.error.code, "INVALID_INPUT");

      await assertShiftStillOpen(db, closeShiftId);
    },
  );

  await context.test(
    "a database failure rolls back the close and leaves the shift open",
    async () => {
      const connection = await mariadb.createConnection(createDatabaseOptions(target));
      await withRollbackTrigger(
        connection,
        async () => {
          const failed = await closeShiftRequest(base, firstCookie, closeShiftId, {
            countedCash: 340_000,
            explanation: "Short by 4,000",
          });
          assert.equal(failed.status, 500);
          assert.deepEqual(await failed.json(), {
            error: {
              code: "INTERNAL_ERROR",
              message: "An unexpected error occurred.",
            },
          });
          await assertShiftStillOpen(db, closeShiftId);
        },
        "SHIFT_CLOSED",
      );
    },
  );

  let closedResult: ShiftCloseDto;

  await context.test(
    "closing records the signed shortage, cash totals, custody IDs, and the captured handover",
    async () => {
      const stateBefore = await handoverRecordsState(db);
      closedResult = await closeShiftOrFail(base, firstCookie, closeShiftId, {
        countedCash: 340_000,
        explanation: "  Short by 4,000  ",
      });

      assert.equal(closedResult.shift.id, closeShiftId);
      assert.equal(closedResult.shift.countedCash, 340_000);
      assert.equal(closedResult.shift.openingBalance, 290_000);
      assert.equal(closedResult.expectedCash, 344_000);
      assert.equal(closedResult.difference, -4_000);
      assert.equal(closedResult.explanation, "Short by 4,000");
      assert.equal(typeof closedResult.shift.closedAt, "string");

      assert.deepEqual(
        closedResult.handover.orders.map(({ id, remainingAmount }) => ({ id, remainingAmount })),
        [{ id: openOrder.id, remainingAmount: 27_500 }],
      );
      assert.deepEqual(
        closedResult.handover.roomRentals.map(({ id, totalAmount, remainingAmount }) => ({
          id,
          totalAmount,
          remainingAmount,
        })),
        [
          { id: activeRental.id, totalAmount: 40_000, remainingAmount: 30_000 },
          { id: unratedRental.id, totalAmount: null, remainingAmount: null },
        ],
      );
      assert.equal(closedResult.handover.refundRequests.length, 3);
      assert.deepEqual(
        closedResult.handover.reconciliationTransactions.map(({ id, status }) => ({ id, status })),
        [{ id: reconciliation.id, status: "RECONCILIATION_REQUIRED" }],
      );

      const closeAudits = await db.auditLog.findMany({
        where: { ...shiftClosedAuditFilter(closeShiftId), entityType: "CashierShift" },
        include: { employee: { select: { id: true, fullName: true } } },
      });
      assert.equal(closeAudits.length, 1);
      const [closeAudit] = closeAudits;
      assert.equal(closeAudit.employeeId, firstCashier.id);
      assert.equal(
        closeAudit.createdAt.toISOString(),
        new Date(closedResult.shift.closedAt!).toISOString(),
      );
      const { handover: capturedHandover, ...details } = auditDetailsObject(
        closeAudit.details,
      );
      assert.deepEqual(details, {
        expectedCash: 344_000,
        countedCash: 340_000,
        difference: -4_000,
        openingBalance: 290_000,
        openingCashAdjustment: 5_000,
        cashCollections: { count: 1, total: 50_000 },
        cashReconciliationRequired: { count: 0, total: 0 },
        cashRefunds: { count: 1, total: 9_000 },
        bankTransferCollections: { count: 1, total: 25_000 },
        bankTransferRefunds: { count: 0, total: 0 },
        cashIn: { count: 1, total: 20_000 },
        cashOut: { count: 1, total: 7_000 },
        ownerEmployeeId: closeFixturesShift.employeeId,
        closedByEmployeeId: firstCashier.id,
        explanation: "Short by 4,000",
      });
      assert.deepEqual(capturedHandover, closedResult.handover);
      assert.deepEqual(auditDetail(closeAudit).details, {
        openingCashAdjustment: 5_000,
        openingBalance: 290_000,
        expectedCash: 344_000,
        countedCash: 340_000,
      });
      assert.deepEqual(await handoverRecordsState(db), stateBefore);
    },
  );

  await context.test(
    "an identical retry replays the stored close and conflicting values are rejected",
    async () => {
      const rowBefore = await db.cashierShift.findUniqueOrThrow({ where: { id: closeShiftId } });
      const auditsBefore = await countShiftClosedAudits(db, closeShiftId);

      const replay = await closeShiftOrFail(base, secondCookie, closeShiftId, {
        countedCash: 340_000,
        explanation: "Short by 4,000",
      });
      assert.deepEqual(replay, closedResult);

      const padded = await closeShiftOrFail(base, firstCookie, closeShiftId, {
        countedCash: 340_000,
        explanation: "  Short by 4,000  ",
      });
      assert.deepEqual(padded, closedResult);

      const conflicts = [
        { countedCash: 339_000, explanation: "Short by 4,000" },
        { countedCash: 340_000, explanation: "Different reason" },
        { countedCash: 340_000 },
      ];
      await Promise.all(
        conflicts.map(async (body) => {
          const rejected = await closeShiftRequest(base, secondCookie, closeShiftId, body);
          assert.equal(rejected.status, 409, JSON.stringify(body));
          assert.equal(
            (await rejected.json()).error.code,
            "SHIFT_ALREADY_CLOSED",
            JSON.stringify(body),
          );
        }),
      );

      const rowAfter = await db.cashierShift.findUniqueOrThrow({ where: { id: closeShiftId } });
      assert.equal(
        rowAfter.closedAt?.toISOString(),
        rowBefore.closedAt?.toISOString(),
      );
      assert.equal(rowAfter.countedCash, 340_000);
      assert.equal(rowAfter.explanation, "Short by 4,000");
      assert.equal(await countShiftClosedAudits(db, closeShiftId), auditsBefore);
    },
  );

  await context.test(
    "after the close the open-shift seam refuses work and the preview keeps the saved handover",
    async () => {
      const missingShift = await readJson(
        await getWithCookie(base, "/api/v1/shifts/current", firstCookie),
        409,
      );
      assert.equal(missingShift.error.code, "SHIFT_NOT_OPEN");

      const refusedMovement = await readJson(
        await movementRequest(base, firstCookie, {
          kind: "CASH_IN",
          amount: 1_000,
          reason: "After close",
        }),
        409,
      );
      assert.equal(refusedMovement.error.code, "SHIFT_NOT_OPEN");
      await assert.rejects(
        requireOpenShiftInTransaction,
        (error: unknown) =>
          error instanceof ApiError && error.status === 409 && error.code === "SHIFT_NOT_OPEN",
      );
      assert.equal(
        await db.shiftCashMovement.count({ where: { shiftId: closeShiftId } }),
        2,
      );

      const preview = handoverPreviewOutput.parse(
        await readJson(
          await getWithCookie(base, "/api/v1/shifts/handover-preview", secondCookie),
          200,
        ),
      );
      assert.equal(preview.shiftOpen, false);
      assert.equal(preview.currentShift, null);
      assert.equal(preview.previousClosedShift?.id, closeShiftId);
      assert.equal(preview.previousCountedCash, 340_000);
      assert.deepEqual(preview.preservedHandover, closedResult.handover);
      assert.deepEqual(preview.pendingHandover, closedResult.handover);

      const notFound = await readJson(
        await closeShiftRequest(base, firstCookie, 999_999, { countedCash: 0 }),
        404,
      );
      assert.equal(notFound.error.code, "SHIFT_NOT_FOUND");
    },
  );

  const overageShift = await openShiftOrFail(base, secondCookie, {});

  await context.test(
    "a later collection attaches to the new shift and an overage needs its explanation",
    async () => {
      assert.equal(overageShift.previousShiftId, closeShiftId);
      assert.equal(overageShift.openingBalance, 340_000);
      const closedShiftCollections = await db.paymentTransaction.count({
        where: { receivedInShiftId: closeShiftId },
      });
      const collection = await cashCollection(db, overageShift.id, 12_000);
      assert.equal(collection.receivedInShiftId, overageShift.id);
      assert.equal(
        await db.paymentTransaction.count({ where: { receivedInShiftId: closeShiftId } }),
        closedShiftCollections,
      );

      const current = await readCurrentShiftOrFail(base, secondCookie);
      assert.equal(current.expectedCash, 352_000);

      const unexplained = await readJson(
        await closeShiftRequest(base, secondCookie, overageShift.id, { countedCash: 362_000 }),
        400,
      );
      assert.equal(unexplained.error.code, "INVALID_INPUT");

      const closed = await closeShiftOrFail(base, secondCookie, overageShift.id, {
        countedCash: 362_000,
        explanation: "Overage found",
      });
      assert.equal(closed.expectedCash, 352_000);
      assert.equal(closed.difference, 10_000);
      assert.equal(closed.explanation, "Overage found");
    },
  );

  const concurrentShift = await openShiftOrFail(base, firstCookie, {});

  await context.test(
    "two concurrent closes on one open shift serialize into a single close",
    async () => {
      assert.equal(concurrentShift.openingBalance, 362_000);
      const current = await readCurrentShiftOrFail(base, firstCookie);
      assert.equal(current.expectedCash, 362_000);

      const responses = await raceConcurrentShiftWrites(db, "close", [
        () =>
          closeShiftRequest(base, firstCookie, concurrentShift.id, { countedCash: 362_000 }),
        () =>
          closeShiftRequest(base, secondCookie, concurrentShift.id, {
            countedCash: 362_000,
            explanation: "   ",
          }),
      ]);
      assert.deepEqual(
        responses.map(({ status }) => status),
        [200, 200],
      );
      const [winner, replay] = await Promise.all(
        responses.map(async (response) =>
          shiftCloseOutput.parse(await readJson(response, 200)),
        ),
      );
      assert.equal(winner.difference, 0);
      assert.equal(winner.explanation, null);
      assert.deepEqual(replay, winner);

      assert.equal(
        await countShiftClosedAudits(db, concurrentShift.id),
        1,
        "the serialized close writes exactly one audit row",
      );
      const row = await db.cashierShift.findUniqueOrThrow({
        where: { id: concurrentShift.id },
      });
      assert.equal(row.countedCash, 362_000);
      assert.equal(row.closedAt?.toISOString(), winner.shift.closedAt);
      assert.equal(
        await db.cashierShift.count({ where: { closedAt: null } }),
        0,
        "both closes leave the drawer closed exactly once",
      );
    },
  );

  await context.test(
    "an in-flight open-shift payment blocks close until committed and lands in expected cash",
    async () => {
      const seamShift = await openShiftOrFail(base, firstCookie, {});
      assert.equal(seamShift.openingBalance, 362_000);

      let resolveSeamAcquired!: () => void;
      const seamAcquired = new Promise<void>((resolve) => {
        resolveSeamAcquired = resolve;
      });
      let releaseSeam!: () => void;
      const seamReleased = new Promise<void>((resolve) => {
        releaseSeam = resolve;
      });
      const paymentWorker = transaction(async (tx) => {
        const open = await requireOpenShift(tx);
        resolveSeamAcquired();
        await seamReleased;
        await tx.paymentTransaction.create({
          data: {
            receivedInShiftId: open.id,
            kind: "COLLECTION",
            method: "CASH",
            amount: 25_000,
            cashTendered: 25_000,
            status: "SUCCEEDED",
          },
        });
        return open.id;
      });

      let closeWorker: Promise<Response> | undefined;
      try {
        await Promise.race([
          seamAcquired,
          paymentWorker.then(
            () => {
              throw new Error("payment finished before signaling shared lock");
            },
            (error: unknown) => {
              throw error;
            },
          ),
          lockProbeTimeout("open-shift seam"),
        ]);

        // Prove requireOpenShift holds a real InnoDB shared lock on the open
        // shift row so closeShift's FOR UPDATE must wait for this payment.
        await assert.rejects(
          transaction(async (tx) => {
            await tx.$queryRaw`
              SELECT id FROM cashier_shifts WHERE id = ${seamShift.id} FOR UPDATE NOWAIT
            `;
          }),
          isMysqlLockConflict,
          "FOR UPDATE NOWAIT must conflict while requireOpenShift holds its shared lock",
        );

        let resolveCloseReachedLock!: () => void;
        const closeReachedLock = new Promise<void>((resolve) => {
          resolveCloseReachedLock = resolve;
        });
        const activeClose = await withShiftRowLockSignal(
          db,
          resolveCloseReachedLock,
          async () => {
            const pending = closeShiftRequest(base, firstCookie, seamShift.id, {
              countedCash: 387_000,
            });
            closeWorker = pending;
            await awaitGateSignal(closeReachedLock, pending, "close shift-row lock");
            releaseSeam();
            return pending;
          },
        );
        assert.equal(await paymentWorker, seamShift.id);

        const stale = await readJson(activeClose, 409);
        assert.equal(stale.error.code, "SHIFT_PREVIEW_CHANGED");
        assert.equal(stale.error.details.preview.expectedCash, 387_000);
        const closed = await closeShiftOrFail(base, firstCookie, seamShift.id, {
          countedCash: 387_000, revision: stale.error.details.preview.revision,
        });
        assert.equal(closed.expectedCash, 387_000);
        assert.equal(closed.difference, 0);
      } finally {
        releaseSeam();
        await Promise.allSettled(closeWorker ? [paymentWorker, closeWorker] : [paymentWorker]);
      }
    },
  );

  await context.test(
    "a drawer cash movement racing a close serializes and never lands on the closed shift",
    async () => {
      const movementRaceShift = await openShiftOrFail(base, firstCookie, {});
      assert.equal(movementRaceShift.openingBalance, 387_000);

      const [closeResponse, movementResponse] = await raceConcurrentShiftWrites(
        db,
        "close-vs-movement",
        [
          () =>
            closeShiftRequest(base, firstCookie, movementRaceShift.id, {
              countedCash: 387_000,
            }),
          () =>
            movementRequest(base, secondCookie, {
              kind: "CASH_IN",
              amount: 15_000,
              reason: "Late change top-up",
            }),
        ],
      );
      const closed = shiftCloseOutput.parse(await readJson(closeResponse, 200));
      assert.equal(closed.expectedCash, 387_000);
      assert.equal(movementResponse.status, 409);
      assert.equal((await movementResponse.json()).error.code, "SHIFT_NOT_OPEN");
      assert.equal(
        await db.shiftCashMovement.count({ where: { shiftId: movementRaceShift.id } }),
        0,
        "no drawer movement may land on a shift that closed concurrently",
      );
    },
  );

  await context.test(
    "operational metrics consume the SHIFT_CLOSED evidence without the cash-movement fallback",
    async () => {
      const closedIds = new Set([closeShiftId, overageShift.id, concurrentShift.id]);
      const closedRows = await db.cashierShift.findMany({
        where: { id: { in: [...closedIds] } },
        select: { id: true, closedAt: true },
        orderBy: [{ closedAt: "asc" }, { id: "asc" }],
      });
      const stamps = closedRows.map(({ closedAt }) => closedAt?.getTime() ?? 0);
      const issues = new Set<MetricIssue>();
      const shifts = await transaction((tx) =>
        cashShiftMetrics(
          tx,
          {
            start: new Date(Math.min(...stamps) - 1_000),
            end: new Date(Math.max(...stamps) + 1_000),
          },
          issues,
        ),
      );
      assert.deepEqual(
        shifts.filter(({ shiftId }) => closedIds.has(shiftId)),
        [
          {
            shiftId: closeShiftId,
            countedCash: 340_000,
            expectedCash: 344_000,
            explanation: "Short by 4,000",
          },
          {
            shiftId: overageShift.id,
            countedCash: 362_000,
            expectedCash: 352_000,
            explanation: "Overage found",
          },
          {
            shiftId: concurrentShift.id,
            countedCash: 362_000,
            expectedCash: 362_000,
            explanation: null,
          },
        ],
      );
      assert.equal(issues.has("SHIFT_CLOSE_EVIDENCE_MISSING"), false);
      assert.equal(issues.has("SHIFT_OTHER_CASH_MOVEMENTS_UNAVAILABLE"), false);
    },
  );

  // --- 6. Shift history list and detail for reporting ---

  await context.test(
    "shift history requires reports.read and grants no drawer control",
    async () => {
      await Promise.all(
        [secondCookie, eventCookie, adminCookie].map((cookie) =>
          expectForbiddenGets(base, cookie, [
            "/api/v1/shifts",
            `/api/v1/shifts/${closeShiftId}`,
          ]),
        ),
      );
    },
  );

  // The ADMIN role holds no implicit grant: history access arrives only when the
  // role is explicitly given reports.read.
  const reportPermission = await db.permission.create({ data: { code: "reports.read" } });
  await db.role.update({
    where: { id: adminRole.id },
    data: { rolePermissions: { create: { permissionId: reportPermission.id } } },
  });
  const reportCookie = adminCookie;

  await context.test(
    "reports.read opens history but never the drawer",
    async () => {
      const drawerResponses = await Promise.all([
        getWithCookie(base, "/api/v1/shifts/current", reportCookie),
        getWithCookie(base, "/api/v1/shifts/handover-preview", reportCookie),
        movementRequest(base, reportCookie, {
          kind: "CASH_IN",
          amount: 1_000,
          reason: "Not allowed",
        }),
        openShiftRequest(base, reportCookie, {}),
        closeShiftRequest(base, reportCookie, closeShiftId, { countedCash: 340_000 }),
      ]);
      await Promise.all(
        drawerResponses.map(async (response) => {
          assert.equal(response.status, 403);
          assert.equal((await response.json()).error.code, "FORBIDDEN");
        }),
      );
      assert.equal(
        await db.cashierShift.count({ where: { closedAt: null } }),
        0,
        "a forbidden open and close leave the drawer untouched",
      );
      assert.equal(await countShiftClosedAudits(db, closeShiftId), 1);
      assert.equal(
        (await listShiftHistoryOrFail(base, reportCookie)).pagination.totalItems,
        await db.cashierShift.count(),
        "the explicit grant reads the drawer history",
      );
    },
  );

  await context.test(
    "the shift history list paginates with stable ordering and filtered totals",
    async () => {
      const total = await db.cashierShift.count();
      const newestFirst = await db.cashierShift.findMany({
        select: { id: true },
        orderBy: [{ openedAt: "desc" }, { id: "desc" }],
      });
      const orderedIds = newestFirst.map((row) => row.id);

      const defaults = await listShiftHistoryOrFail(base, reportCookie);
      assert.deepEqual(defaults.pagination, {
        page: 1,
        pageSize: 10,
        totalItems: total,
        totalPages: Math.ceil(total / 10),
      });
      assert.deepEqual(
        defaults.items.map((row) => row.id),
        orderedIds,
      );

      const firstPage = await listShiftHistoryOrFail(base, reportCookie, "page=1&pageSize=3");
      const secondPage = await listShiftHistoryOrFail(base, reportCookie, "page=2&pageSize=3");
      assert.equal(firstPage.pagination.totalPages, Math.ceil(total / 3));
      assert.deepEqual(
        firstPage.items.map((row) => row.id),
        orderedIds.slice(0, 3),
      );
      assert.deepEqual(
        secondPage.items.map((row) => row.id),
        orderedIds.slice(3, 6),
      );
      assert.equal(
        new Set([...firstPage.items, ...secondPage.items].map((row) => row.id)).size,
        firstPage.items.length + secondPage.items.length,
        "consecutive pages never repeat a shift",
      );

      const beyond = await listShiftHistoryOrFail(base, reportCookie, "page=9&pageSize=3");
      assert.deepEqual(beyond.items, []);
      assert.equal(beyond.pagination.totalItems, total);
      assert.equal(beyond.pagination.totalPages, Math.ceil(total / 3));

      const all = await listShiftHistoryOrFail(base, reportCookie, "pageSize=50");
      const closedRow = all.items.find((row) => row.id === closeShiftId);
      assert.ok(closedRow);
      assert.equal(closedRow.status, "CLOSED");
      assert.equal(closedRow.employee.id, closeFixturesShift.employeeId);
      assert.equal(closedRow.employee.fullName, "shifts-sales-1");
      assert.equal(closedRow.openedAt, closeFixturesShift.openedAt);
      assert.equal(closedRow.openingBalance, 290_000);
      assert.equal(closedRow.countedCash, 340_000);
    },
  );

  await context.test(
    "the shift history list filters by date range, employee, and status and sorts on allowlisted fields",
    async () => {
      const rows = await db.cashierShift.findMany({
        select: { id: true, employeeId: true, openedAt: true },
      });
      const stamps = rows.map((row) => row.openedAt.getTime());
      const earliest = new Date(Math.min(...stamps));
      const latest = new Date(Math.max(...stamps));
      const afterLatest = new Date(latest.getTime() + 1_000);

      const ranged = await listShiftHistoryOrFail(
        base,
        reportCookie,
        `from=${earliest.toISOString()}&to=${afterLatest.toISOString()}&pageSize=50`,
      );
      assert.equal(ranged.pagination.totalItems, rows.length);

      const beforeEarliest = await listShiftHistoryOrFail(
        base,
        reportCookie,
        `to=${earliest.toISOString()}`,
      );
      assert.deepEqual(beforeEarliest.items, []);
      assert.equal(beforeEarliest.pagination.totalItems, 0);
      assert.equal(beforeEarliest.pagination.totalPages, 0);

      const fromLatest = await listShiftHistoryOrFail(
        base,
        reportCookie,
        `from=${latest.toISOString()}&pageSize=50`,
      );
      const latestIds = rows
        .filter((row) => row.openedAt.getTime() === latest.getTime())
        .map((row) => row.id)
        .sort((left, right) => left - right);
      assert.deepEqual(
        fromLatest.items.map((row) => row.id).sort((left, right) => left - right),
        latestIds,
      );

      const mine = await listShiftHistoryOrFail(
        base,
        reportCookie,
        `employeeId=${firstCashier.id}&pageSize=50`,
      );
      const myIds = rows
        .filter((row) => row.employeeId === firstCashier.id)
        .map((row) => row.id)
        .sort((left, right) => left - right);
      assert.ok(myIds.length > 0);
      assert.deepEqual(
        mine.items.map((row) => row.id).sort((left, right) => left - right),
        myIds,
      );

      const closedOnly = await listShiftHistoryOrFail(
        base,
        reportCookie,
        "status=CLOSED&pageSize=50",
      );
      assert.equal(closedOnly.pagination.totalItems, rows.length);
      const openOnly = await listShiftHistoryOrFail(base, reportCookie, "status=OPEN");
      assert.equal(openOnly.pagination.totalItems, 0);

      const ascending = await listShiftHistoryOrFail(
        base,
        reportCookie,
        "sortBy=id&sortOrder=asc&pageSize=50",
      );
      assert.deepEqual(
        ascending.items.map((row) => row.id),
        rows.map((row) => row.id).sort((left, right) => left - right),
      );

      const closedLatest = await listShiftHistoryOrFail(
        base,
        reportCookie,
        "sortBy=closedAt&sortOrder=desc&pageSize=50",
      );
      const closedOrder = await db.cashierShift.findMany({
        select: { id: true },
        orderBy: [{ closedAt: "desc" }, { id: "desc" }],
      });
      assert.deepEqual(
        closedLatest.items.map((row) => row.id),
        closedOrder.map((row) => row.id),
      );
    },
  );

  const reportShift = await openShiftOrFail(base, firstCookie, {});

  await context.test(
    "an open shift detail reports live running totals and no close fields",
    async () => {
      const movement = await movementRequest(base, firstCookie, {
        kind: "CASH_IN",
        amount: 15_000,
        reason: "Float top-up",
      });
      assert.equal(movement.status, 201);
      await cashCollection(db, reportShift.id, 22_000);
      await bankCollection(db, reportShift.id, 9_000, "BANK-REPORT-1");

      const detail = await readShiftDetailOrFail(base, reportCookie, reportShift.id);
      assert.equal(detail.shift.id, reportShift.id);
      assert.equal(detail.shift.closedAt, null);
      assert.equal(detail.shift.openingBalance, 387_000);
      assert.equal(detail.employee.id, firstCashier.id);
      assert.equal(detail.employee.fullName, "shifts-sales-1");
      assert.equal(detail.expectedCash, 424_000);
      assert.equal(detail.countedCash, null);
      assert.equal(detail.difference, null);
      assert.equal(detail.explanation, null);
      assert.equal(detail.handover, null);
      assert.deepEqual(detail.cash.cashCollections, { count: 1, total: 22_000 });
      assert.deepEqual(detail.cash.cashRefunds, { count: 0, total: 0 });
      assert.deepEqual(detail.cash.bankTransferCollections, { count: 1, total: 9_000 });
      assert.deepEqual(detail.cash.cashIn, { count: 1, total: 15_000 });
      assert.deepEqual(detail.cash.cashOut, { count: 0, total: 0 });
      assert.deepEqual(
        detail.cash.movements.map(({ kind, amount, reason }) => ({ kind, amount, reason })),
        [{ kind: "CASH_IN", amount: 15_000, reason: "Float top-up" }],
      );

      const openOnly = await listShiftHistoryOrFail(base, reportCookie, "status=OPEN");
      assert.deepEqual(
        openOnly.items.map((row) => row.id),
        [reportShift.id],
      );
      assert.equal(openOnly.items[0].status, "OPEN");
      assert.equal(openOnly.items[0].countedCash, null);
    },
  );

  await context.test(
    "a closed shift detail reports the reconciliation and preserved handover",
    async () => {
      const detail = await readShiftDetailOrFail(base, reportCookie, closeShiftId);
      assert.equal(detail.shift.id, closeShiftId);
      assert.equal(detail.shift.closedAt, closedResult.shift.closedAt);
      assert.equal(detail.shift.openingBalance, 290_000);
      assert.equal(detail.employee.id, closeFixturesShift.employeeId);
      assert.equal(detail.expectedCash, 344_000);
      assert.equal(detail.countedCash, 340_000);
      assert.equal(detail.difference, -4_000);
      assert.equal(detail.explanation, "Short by 4,000");
      assert.deepEqual(detail.handover, closedResult.handover);
      assert.deepEqual(detail.cash.cashCollections, { count: 1, total: 50_000 });
      assert.deepEqual(detail.cash.cashRefunds, { count: 1, total: 9_000 });
      assert.deepEqual(detail.cash.bankTransferCollections, { count: 1, total: 25_000 });
      assert.deepEqual(detail.cash.bankTransferRefunds, { count: 0, total: 0 });
      assert.deepEqual(detail.cash.cashIn, { count: 1, total: 20_000 });
      assert.deepEqual(detail.cash.cashOut, { count: 1, total: 7_000 });
      assert.deepEqual(
        detail.cash.movements.map(({ kind, amount, reason }) => ({ kind, amount, reason }))
          .sort((left, right) => left.kind.localeCompare(right.kind)),
        [
          { kind: "CASH_IN", amount: 20_000, reason: "Float top-up" },
          { kind: "CASH_OUT", amount: 7_000, reason: "Ice purchase" },
        ],
      );

      const notFound = await getWithCookie(base, "/api/v1/shifts/999999", reportCookie);
      assert.equal(notFound.status, 404);
      assert.equal((await notFound.json()).error.code, "SHIFT_NOT_FOUND");
    },
  );

  await context.test(
    "a closed shift without a complete close snapshot falls back to the frozen ledger",
    async () => {
      const closedOutside = await readShiftDetailOrFail(base, reportCookie, drawerShift.id);
      assert.equal(closedOutside.countedCash, 285_000);
      assert.equal(closedOutside.expectedCash, 285_000);
      assert.equal(closedOutside.difference, 0);
      assert.equal(closedOutside.explanation, null);
      assert.equal(closedOutside.handover, null);
      assert.deepEqual(closedOutside.cash.cashIn, { count: 1, total: 30_000 });
      assert.deepEqual(closedOutside.cash.cashOut, { count: 1, total: 10_000 });

      const preservedOnly = await readShiftDetailOrFail(
        base,
        reportCookie,
        drawerShift.previousShiftId!,
      );
      assert.equal(preservedOnly.countedCash, 200_000);
      assert.equal(preservedOnly.expectedCash, 200_000);
      assert.deepEqual(preservedOnly.cash.cashCollections, { count: 2, total: 35_000 });
      assert.equal(preservedOnly.difference, 0);
      assert.equal(preservedOnly.handover?.orders.length, 1);
      assert.equal(preservedOnly.handover?.roomRentals.length, 1);

      const legacyReplay = await closeShiftRequest(base, firstCookie, drawerShift.id, {
        countedCash: 285_000,
      });
      assert.equal(legacyReplay.status, 409);
      assert.equal((await legacyReplay.json()).error.code, "SHIFT_ALREADY_CLOSED");
    },
  );
  await context.test("a changed close preview keeps the shift open for a new review", async () => {
    const current = async () => readJson(
      await getWithCookie(base, "/api/v1/shifts/current", firstCookie), 200,
    );
    const before = await current();
    const unrelated = await db.order.create({
      data: {
        createdInShiftId: reportShift.id,
        serviceType: "TAKEAWAY",
        status: "OPEN",
        totalAmount: 48_000,
      },
    });
    const changedWork = await readJson(await closeShiftRequest(base, firstCookie, reportShift.id, {
      countedCash: before.expectedCash,
      revision: before.revision,
    }), 409);
    assert.equal(changedWork.error.code, "SHIFT_PREVIEW_CHANGED");
    assert.equal(changedWork.error.details.operation, "CLOSE");
    const fresh = currentShiftOutput.parse(changedWork.error.details.preview);
    assert.ok(fresh.pendingHandover.orders.some((order) => order.id === unrelated.id));
    assert.equal((await current()).shift.id, reportShift.id);

    const movement = await movementRequest(base, secondCookie, {
      kind: "CASH_IN", amount: 15_000, reason: "Drawer float after preview",
    });
    assert.equal(movement.status, 201);
    const changedCash = await readJson(await closeShiftRequest(base, firstCookie, reportShift.id, {
      countedCash: fresh.expectedCash,
      explanation: "Counted before float was added",
      revision: fresh.revision,
    }), 409);
    assert.equal(changedCash.error.code, "SHIFT_PREVIEW_CHANGED");
    const latest = currentShiftOutput.parse(changedCash.error.details.preview);
    assert.equal(latest.expectedCash, 439_000);
    assert.equal(await db.auditLog.count({
      where: { action: "SHIFT_CLOSED", entityKey: { path: "$.id", equals: reportShift.id } },
    }), 0);
    const retry = await closeShiftOrFail(base, firstCookie, reportShift.id, {
      countedCash: latest.expectedCash, revision: latest.revision,
    });
    assert.equal(retry.difference, 0);
  });

  await context.test("opening requires the latest handover and sales staff can reload the closed result", async () => {
    const getPreview = async () => handoverPreviewOutput.parse(await readJson(
      await getWithCookie(base, "/api/v1/shifts/handover-preview", firstCookie), 200,
    ));
    const previous = await getPreview();
    assert.equal(previous.previousReconciliation?.shift.id, reportShift.id);
    assert.equal(previous.previousReconciliation?.closedByEmployee?.id, firstCashier.id);
    assert.equal(previous.previousReconciliation?.difference, 0);
    assert.equal((await getWithCookie(base, "/api/v1/shifts/" + reportShift.id, firstCookie)).status, 403);

    const interim = await openShiftOrFail(base, secondCookie, { revision: previous.revision });
    await closeShiftOrFail(base, secondCookie, interim.id, { countedCash: interim.openingBalance });
    const stale = await readJson(await openShiftRequest(base, firstCookie, { revision: previous.revision }), 409);
    assert.equal(stale.error.code, "SHIFT_PREVIEW_CHANGED");
    assert.equal(stale.error.details.operation, "OPEN");
    const fresh = handoverPreviewOutput.parse(stale.error.details.preview);
    assert.equal(fresh.previousClosedShift?.id, interim.id);
    const accepted = await openShiftOrFail(base, firstCookie, { revision: fresh.revision });
    const next = await getPreview();
    assert.equal(next.acceptedHandover?.sourceShiftId, interim.id);
    assert.equal(next.acceptedHandover?.receivingShiftId, accepted.id);
    assert.equal(
      next.acceptedHandover?.work.orders.find((order) => order.id === openOrder.id)?.sourceShiftId,
      interim.id,
    );
  });

  await context.test("a cash movement retry replays the same record, even after the shift closes", async () => {
    const active = await readCurrentShiftOrFail(base, firstCookie);
    const payload = {
      shiftId: active.shift.id,
      requestId: "ab26c409-1e4f-4c35-846b-6ed46a05ab26",
      kind: "CASH_IN",
      amount: 20_000,
      reason: "Float correction",
    };
    const same = await Promise.all([
      movementRequest(base, firstCookie, payload),
      movementRequest(base, firstCookie, payload),
    ]);
    const saved = await readJson(same[0], 201);
    assert.deepEqual(await readJson(same[1], 201), saved);
    for (const [cookie, fields] of [
      [firstCookie, { amount: 21_000 }],
      [firstCookie, { reason: "Different adjustment" }],
      [firstCookie, { shiftId: active.shift.id + 1 }],
      [secondCookie, {}],
    ] as const) {
      const conflict = await readJson(await movementRequest(base, cookie, { ...payload, ...fields }), 409); // NOSONAR: compare each request against the same stored movement in order.
      assert.equal(conflict.error.code, "SHIFT_REQUEST_CONFLICT");
    }

    const withMovement = await readCurrentShiftOrFail(base, firstCookie);
    assert.deepEqual(withMovement.cash.cashIn, { count: 1, total: 20_000 });
    assert.equal(await db.auditLog.count({
      where: { action: "SHIFT_CASH_MOVEMENT_RECORDED", entityKey: { path: "$.id", equals: active.shift.id } },
    }), 1);
    await closeShiftOrFail(base, firstCookie, active.shift.id, {
      countedCash: withMovement.expectedCash, revision: withMovement.revision,
    });
    const next = await openShiftOrFail(base, firstCookie);
    assert.deepEqual(await readJson(await movementRequest(base, firstCookie, payload), 201), saved);
    assert.equal((await readCurrentShiftOrFail(base, firstCookie)).cash.cashIn.total, 0);
    const stale = await readJson(await movementRequest(base, firstCookie, {
      ...payload, requestId: "ec26c409-1e4f-4c35-846b-6ed46a05ab26",
    }), 409);
    assert.equal(stale.error.code, "SHIFT_TARGET_CHANGED");
    assert.equal((await readCurrentShiftOrFail(base, firstCookie)).shift.id, next.id);
  });

  await context.test("reconciling cash moves the live breakdown and preserves the closed figures", async () => {
    const shift = await readCurrentShiftOrFail(base, firstCookie);
    const resolvedBeforeClose = await cashCollection(db, shift.shift.id, 40_000, "RECONCILIATION_REQUIRED");
    const pending = await readCurrentShiftOrFail(base, firstCookie);
    assert.equal(pending.expectedCash - shift.expectedCash, 40_000);
    assert.deepEqual(pending.cash.cashReconciliationRequired, { count: 1, total: 40_000 });
    await db.paymentTransaction.update({
      where: { id: resolvedBeforeClose.id }, data: { status: "SUCCEEDED" },
    });
    const settled = await readCurrentShiftOrFail(base, firstCookie);
    assert.equal(settled.expectedCash, pending.expectedCash);
    assert.deepEqual(settled.cash.cashReconciliationRequired, { count: 0, total: 0 });
    const resolvedAfterClose = await cashCollection(db, shift.shift.id, 30_000, "RECONCILIATION_REQUIRED");
    const latest = await readCurrentShiftOrFail(base, firstCookie);
    assert.equal(latest.expectedCash - shift.expectedCash, 70_000);
    await closeShiftOrFail(base, firstCookie, shift.shift.id, {
      countedCash: latest.expectedCash, revision: latest.revision,
    });
    const saved = await readShiftDetailOrFail(base, reportCookie, shift.shift.id);
    assert.deepEqual(saved.cash.cashReconciliationRequired, { count: 1, total: 30_000 });
    await db.paymentTransaction.update({
      where: { id: resolvedAfterClose.id }, data: { status: "SUCCEEDED" },
    });
    const reconciled = await readShiftDetailOrFail(base, reportCookie, shift.shift.id);
    assert.deepEqual(reconciled.cash, saved.cash);
    assert.equal(reconciled.expectedCash, saved.expectedCash);
  });
});
