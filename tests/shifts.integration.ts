import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { ApiError } from "../src/common/api-error.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { transaction, type Transaction } from "../src/database/transaction.ts";
import { hashPassword } from "../src/modules/auth/auth-password.ts";
import { auditDetail } from "../src/modules/audit-logs/audit-logs.presenter.ts";
import {
  currentShiftOutput,
  handoverPreviewOutput,
  shiftCashMovementOutput,
  shiftOutput,
} from "../src/modules/shifts/shifts.schema.ts";
import { findOpenShift, requireOpenShift } from "../src/modules/shifts/shifts.public.ts";
import { serve } from "./support/http-fixture.ts";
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

async function withGatedDrawer<T>(
  db: Database,
  gate: DrawerGate,
  run: () => Promise<T>,
): Promise<T> {
  const original = db.$transaction;
  db.$transaction = ((work: (tx: Transaction) => Promise<unknown>, options?: unknown) =>
    original.call(
      db,
      (tx: Transaction) => work(gatedDrawerTransaction(tx, gate)),
      options as Parameters<typeof original>[1],
    )) as unknown as typeof db.$transaction;
  try {
    return await run();
  } finally {
    db.$transaction = original;
  }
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
 * Race two opens so the first request holds the sentinel while the second is
 * rejected by the server's `NOWAIT` check; only then release the first.
 */
async function raceConcurrentOpens(
  db: Database,
  workers: readonly [() => Promise<Response>, () => Promise<Response>],
): Promise<[Response, Response]> {
  const gate = createDrawerGate();
  const started: Promise<Response>[] = [];
  try {
    await withGatedDrawer(db, gate, async () => {
      started.push(workers[0]());
      await awaitGateSignal(gate.acquired, started[0], "first open");
      started.push(workers[1]());
      await awaitGateSignal(gate.conflicted, started[1], "second open");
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

function openShiftRequest(base: string, cookie: string, body?: unknown) {
  return fetch(base + "/api/v1/shifts/open", {
    method: "POST",
    headers: {
      cookie,
      ...(body === undefined ? {} : { "content-type": "application/json" }),
    },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
}

function movementRequest(base: string, cookie: string, body: unknown) {
  return fetch(base + "/api/v1/shifts/current/cash-movements", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: JSON.stringify(body),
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

test("cashier shift open chains the drawer handover without moving prior money", async (context) => {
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
      const responses = await raceConcurrentOpens(db, [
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
      assert.deepEqual(openedAudit[0].details, {
        openingBalance: 50_000,
        openingCashAdjustment: 50_000,
      });
      assert.deepEqual(auditDetail(openedAudit[0]).details, openedAudit[0].details);
    },
  );

  const firstShift = await db.cashierShift.findFirstOrThrow({ where: { closedAt: null } });
  const closedAt = new Date("2026-12-17T09:00:00.000Z");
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
        data: { closedAt: new Date("2026-12-17T17:00:00.000Z"), countedCash: 200_000 },
      });

      const responses = await raceConcurrentOpens(db, [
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
          await Promise.all(
            ["/api/v1/shifts/current", "/api/v1/shifts/handover-preview"].map(
              async (path) => {
                const denied = await getWithCookie(base, path, cookie);
                assert.equal(denied.status, 403, path);
                assert.equal((await denied.json()).error.code, "FORBIDDEN", path);
              },
            ),
          );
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
      assert.equal(current.expectedCash, 285_000);
      assert.deepEqual(current.cash.cashCollections, { count: 2, total: 70_000 });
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
          totalAmount: 100_000,
          collectedAmount: 75_000,
          remainingAmount: 25_000,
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
    data: { closedAt: new Date("2026-12-18T01:00:00.000Z"), countedCash: 285_000 },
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
});
