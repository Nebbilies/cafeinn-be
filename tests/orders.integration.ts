import assert from "node:assert/strict";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createApp } from "../src/app.ts";
import { isMysqlLockConflict } from "../src/database/mysql-lock-conflict.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { transaction, type Transaction } from "../src/database/transaction.ts";
import {
  auditOrderCreatedDetails,
  auditOrderItemsChangedDetails,
} from "../src/modules/audit-logs/audit-logs.schema.ts";
import {
  openOrReuseRoomChargeOrder,
  recalculateOrderTotal,
} from "../src/modules/orders/orders.public.ts";
import {
  openOrderOutput,
  orderDto,
  orderEntryOutput,
  orderItemsOutput,
} from "../src/modules/orders/orders.schema.ts";
import {
  lockActiveRental,
  lockRental,
} from "../src/modules/rentals/rentals.public.ts";
import {
  isRowLockOn,
  login,
  requestJson,
  waitForLockPoint,
  withArmedTransactions,
} from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import {
  addHours,
  linkRentalToOrder,
  ORDERS_STAFF_PASSWORD,
  POS_NOON,
  seedCollection,
  seedDiningTable,
  seedEventSurcharge,
  seedOrder,
  seedOrderItem,
  seedOrdersBase,
  seedOrderStaff,
  seedRental,
  seedRoom,
} from "./support/orders-fixture.ts";
import { ordersTestDatabaseUrl } from "./support/orders-test-database.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
process.env.DATABASE_URL = ordersTestDatabaseUrl(
  process.env.ORDERS_TEST_DATABASE_URL,
);

const db = getPrisma();

/** Proves the caller transaction still holds the row lock when a second session asks for it. */
function probeLockConflict(rentalId: number) {
  return transaction((other) =>
    other.$queryRaw`SELECT id FROM room_rentals WHERE id = ${rentalId} FOR UPDATE NOWAIT`,
  ).then(
    () => null,
    (error: unknown) => error,
  );
}

type HttpResult = Awaited<ReturnType<typeof requestJson>>;

/** The ORDER_CREATED audit written for one order, parsed and attributed to its actor. */
async function readCreatedAudit(orderId: number) {
  const row = await db.auditLog.findFirstOrThrow({
    where: {
      action: "ORDER_CREATED",
      entityKey: { path: "$.id", equals: orderId },
    },
    select: { employeeId: true, details: true },
  });
  return {
    employeeId: row.employeeId,
    details: auditOrderCreatedDetails.parse(row.details),
  };
}

/**
 * Both workers of one idempotent entry race must settle 201/200 on the same
 * order: exactly one of them created it and the other replayed or reused it.
 */
function expectRacedEntries(left: HttpResult, right: HttpResult) {
  assert.deepEqual(
    [left.status, right.status].sort((firstStatus, secondStatus) => firstStatus - secondStatus),
    [200, 201],
  );
  const entries = [left, right].map((response) =>
    orderEntryOutput.parse(response.body),
  );
  assert.equal(entries[0].order.id, entries[1].order.id);
  assert.equal(entries.filter((entry) => entry.created).length, 1);
  return entries;
}

type GatedRace<T> = {
  label: string;
  arm: (tx: Transaction) => Transaction;
  /** Resolves when the first worker holds the real database gate. */
  firstReached: Promise<void>;
  /** Resolves when the contender's gated statement really executed. */
  contenderReached: Promise<void>;
  release: () => void;
  startFirst: () => Promise<T>;
  startSecond: () => Promise<T>;
};

/**
 * Starts the first worker, waits until it holds the real database gate, starts
 * the contender, and proves the contender stays blocked while the gate is held.
 * The gate is released in `finally`, so both workers are always settled even
 * when the blocked assertion fails.
 */
async function raceGatedWorkers<T>(race: GatedRace<T>): Promise<[T, T]> {
  let first: Promise<T> | undefined;
  let second: Promise<T> | undefined;
  try {
    await withArmedTransactions(race.arm, async () => {
      first = race.startFirst();
      await waitForLockPoint(race.firstReached, first, `${race.label} first worker`);
      second = race.startSecond();
      const contender = await Promise.race([
        race.contenderReached.then(() => "executed" as const),
        delay(750, "blocked" as const, { ref: false }),
      ]);
      assert.equal(
        contender,
        "blocked",
        `${race.label}: the contender must block on the database gate`,
      );
    });
  } finally {
    race.release();
  }
  if (!first || !second) throw new Error(`${race.label} workers were not started`);
  return Promise.all([first, second]);
}

/**
 * Runs two dine-in entries for the same table with the first parked while it
 * holds the real `dining_tables` row lock. The contender signals in the `finally`
 * around its blocking lock query, so it can only fire after the database lets it
 * through; the race below expects it not to fire while the first worker holds
 * the row, which proves server-side serialization rather than a timing gap.
 */
function raceDineInTableLock(
  base: string,
  firstCookie: string,
  secondCookie: string,
  tableId: number,
  body: unknown,
): Promise<{ first: HttpResult; second: HttpResult }> {
  let signalFirstLocked!: () => void;
  const firstLocked = new Promise<void>((resolve) => {
    signalFirstLocked = resolve;
  });
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => {
    releaseFirst = resolve;
  });
  let signalSecondProbed!: () => void;
  const secondProbed = new Promise<void>((resolve) => {
    signalSecondProbed = resolve;
  });
  let matchedLocks = 0;

  function armTableLock(tx: Transaction): Transaction {
    return new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop !== "$queryRaw") return Reflect.get(target, prop, receiver);
        return async (strings: TemplateStringsArray, ...values: unknown[]) => {
          if (!isRowLockOn(strings, values, "dining_tables", tableId)) {
            return target.$queryRaw(strings, ...values);
          }
          matchedLocks += 1;
          if (matchedLocks === 1) {
            const rows = await target.$queryRaw(strings, ...values);
            signalFirstLocked();
            await firstGate;
            return rows;
          }
          try {
            return await target.$queryRaw(strings, ...values);
          } finally {
            signalSecondProbed();
          }
        };
      },
    });
  }

  return raceGatedWorkers({
    label: "dine-in entry",
    arm: armTableLock,
    firstReached: firstLocked,
    contenderReached: secondProbed,
    release: releaseFirst,
    startFirst: () =>
      requestJson(base, "POST", "/api/v1/orders", firstCookie, body),
    startSecond: () =>
      requestJson(base, "POST", "/api/v1/orders", secondCookie, body),
  }).then(([first, second]) => {
    assert.equal(matchedLocks, 2, "both workers must pass the real table lock");
    return { first, second };
  });
}

type KeyInsertGate = ReturnType<typeof createKeyInsertGate>;

/**
 * Gates the first `order_idempotency_keys` insert so a takeaway race can prove
 * that the second submission blocks on the unique request key itself: the first
 * worker holds its uncommitted key row, and the contender only completes once
 * the database rejects its duplicate insert.
 */
function createKeyInsertGate() {
  let matched = 0;
  let signalFirst!: () => void;
  const firstReached = new Promise<void>((resolve) => {
    signalFirst = resolve;
  });
  let releaseGate!: () => void;
  const gate = new Promise<void>((resolve) => {
    releaseGate = resolve;
  });
  let signalContender!: () => void;
  const contenderReached = new Promise<void>((resolve) => {
    signalContender = resolve;
  });

  function gatedCreate(run: () => Promise<unknown>): Promise<unknown> {
    matched += 1;
    if (matched > 1) return run().finally(() => signalContender());
    return run().then(async (row) => {
      signalFirst();
      await gate;
      return row;
    });
  }

  function arm(tx: Transaction): Transaction {
    return new Proxy(tx, {
      get(target, prop, receiver) {
        const value: unknown = Reflect.get(target, prop, receiver);
        if (prop !== "orderIdempotencyKey") return value;
        const delegate = value as Transaction["orderIdempotencyKey"];
        const create = delegate.create as unknown as (
          ...args: unknown[]
        ) => Promise<unknown>;
        return new Proxy(delegate, {
          get(model, modelProp, modelReceiver) {
            if (modelProp !== "create") {
              return Reflect.get(model, modelProp, modelReceiver);
            }
            return (args: unknown) =>
              gatedCreate(() => Reflect.apply(create, model, [args]));
          },
        });
      },
    });
  }

  return {
    arm,
    firstReached,
    contenderReached,
    release: () => releaseGate(),
    matched: () => matched,
  };
}

/** A menu item that cannot be sold must roll back the whole entry and write nothing. */
async function expectUnavailableItemRollsBack(
  base: string,
  cookie: string,
  db: ReturnType<typeof getPrisma>,
  tableId: number,
  menuItemId: number,
) {
  const ordersBefore = await db.order.count();
  const response = await requestJson(base, "POST", "/api/v1/orders", cookie, {
    serviceType: "DINE_IN",
    diningTableId: tableId,
    lines: [{ menuItemId, quantity: 1 }],
  });
  assert.equal(response.status, 409);
  assert.equal(response.body.error.code, "MENU_ITEM_UNAVAILABLE");
  assert.equal(await db.order.count(), ordersBefore);
  assert.equal(
    (await db.diningTable.findUniqueOrThrow({ where: { id: tableId } })).occupancy,
    "VACANT",
  );
}

test("POS order foundation on isolated MySQL", async (context) => {
  context.after(disconnectDatabase);
  assert.equal(await db.employee.count(), 0, "Use a freshly migrated, empty test database");
  assert.equal(await db.order.count(), 0);
  const base = await seedOrdersBase(db);
  const secondRoom = await seedRoom(db, "P2", "POS room two");
  const http = await serve(createApp(), context);
  const staffAccounts = await seedOrderStaff(db);
  const viewer = await login(
    http,
    staffAccounts.cashier.username,
    ORDERS_STAFF_PASSWORD,
  );
  const floorViewer = await login(
    http,
    staffAccounts.floor.username,
    ORDERS_STAFF_PASSWORD,
  );
  const secondViewer = await login(
    http,
    staffAccounts.cashier2.username,
    ORDERS_STAFF_PASSWORD,
  );

  await context.test("lockActiveRental reports a missing rental", async () => {
    await assert.rejects(transaction((tx) => lockActiveRental(tx, 9_999_999)), {
      code: "RENTAL_NOT_FOUND",
    });
  });

  await context.test("lockActiveRental locks the active rental row for the caller", async () => {
    const active = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
    });
    await transaction(async (tx) => {
      const locked = await lockActiveRental(tx, active.id);
      assert.equal(locked.id, active.id);
      assert.equal(locked.checkedOutAt, null);
      assert.deepEqual(locked.chainIds, [active.id]);
      const contention = await probeLockConflict(active.id);
      assert.ok(
        isMysqlLockConflict(contention),
        "the active rental row must stay locked for the caller transaction",
      );
    });
  });

  await context.test("a checked-out rental is readable but not serviceable", async () => {
    const closed = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
      checkedOutAt: addHours(POS_NOON, 1),
      amount: 50_000,
    });
    const rental = await transaction((tx) => lockRental(tx, closed.id));
    assert.equal(rental.checkedOutAt?.toISOString(), addHours(POS_NOON, 1).toISOString());
    await assert.rejects(transaction((tx) => lockActiveRental(tx, closed.id)), {
      code: "RENTAL_NOT_IN_USE",
    });
  });

  await context.test("a room transfer resolves both directions to the active rental", async () => {
    const transferredFrom = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
      checkedOutAt: addHours(POS_NOON, 1),
      amount: 50_000,
    });
    const transferredTo = await seedRental(db, {
      roomId: secondRoom.id,
      checkedInAt: addHours(POS_NOON, 1),
    });
    await db.auditLog.create({
      data: {
        action: "ROOM_MOVED",
        entityType: "RoomRental",
        entityKey: { id: transferredTo.id },
        details: { oldRentalId: transferredFrom.id, newRentalId: transferredTo.id },
      },
    });
    const chain = [transferredFrom.id, transferredTo.id];
    await transaction(async (tx) => {
      const fromOld = await lockActiveRental(tx, transferredFrom.id);
      assert.equal(fromOld.id, transferredTo.id);
      assert.deepEqual(fromOld.chainIds, chain);
      const fromCurrent = await lockActiveRental(tx, transferredTo.id);
      assert.equal(fromCurrent.id, transferredTo.id);
      assert.deepEqual(fromCurrent.chainIds, chain);
    });
  });

  await context.test("recalculateOrderTotal persists the three-source total", async () => {
    const chargeable = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
      checkedOutAt: addHours(POS_NOON, 2),
      amount: 60_000,
    });
    const unbilled = await seedRental(db, {
      roomId: secondRoom.id,
      checkedInAt: POS_NOON,
      checkedOutAt: addHours(POS_NOON, 2),
    });
    const unlinked = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: addHours(POS_NOON, 5),
      checkedOutAt: addHours(POS_NOON, 6),
      amount: 99_000,
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: chargeable.id,
    });
    await linkRentalToOrder(db, chargeable.id, order.id);
    await linkRentalToOrder(db, unbilled.id, order.id);
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 3,
      cancelledQuantity: 1,
      unitPrice: 25_000,
    });
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 10_000,
    });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: order.id,
      amount: 20_000,
    });
    const collection = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 150_000,
      allocations: [
        { orderId: order.id, amount: 80_000 },
        { eventSurchargeId: surcharge.id, amount: 20_000 },
        { roomRentalId: chargeable.id, amount: 50_000 },
      ],
    });
    await db.refundRequest.create({
      data: {
        allocationId: collection.paymentAllocations[0].id,
        amount: 30_000,
        status: "COMPLETED",
        reason: "POS test refund",
      },
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 10_000,
      status: "PENDING",
      allocations: [{ orderId: order.id, amount: 10_000 }],
    });

    const recalculated = await transaction((tx) =>
      recalculateOrderTotal(tx, order.id),
    );
    assert.deepEqual(recalculated, {
      orderId: order.id,
      status: "OPEN",
      itemsAmount: 70_000,
      surchargeAmount: 20_000,
      roomCharge: 60_000,
      totalAmount: 150_000,
      paidAmount: 120_000,
      dueAmount: 30_000,
    });
    const persisted = await db.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    assert.equal(persisted.totalAmount, 150_000);
    const untouched = await db.roomRental.findUniqueOrThrow({
      where: { id: unlinked.id },
    });
    assert.equal(untouched.roomChargeOrderId, null);

    await assert.rejects(transaction((tx) => recalculateOrderTotal(tx, 9_999_999)), {
      code: "ORDER_NOT_FOUND",
    });
  });

  await context.test("order idempotency keys reject a repeated scope and request key", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id });
    const request = {
      scope: "ORDER_TAKEAWAY_CREATE",
      requestKey: "request-0001",
      requestFingerprint: "a".repeat(64),
      orderId: order.id,
    };
    await db.orderIdempotencyKey.create({ data: request });
    await assert.rejects(db.orderIdempotencyKey.create({ data: request }), {
      code: "P2002",
    });

    const raced = await Promise.allSettled([
      db.orderIdempotencyKey.create({
        data: { ...request, requestKey: "request-0002" },
      }),
      db.orderIdempotencyKey.create({
        data: { ...request, requestKey: "request-0002" },
      }),
    ]);
    assert.equal(raced.filter((result) => result.status === "fulfilled").length, 1);
    assert.equal(raced.filter((result) => result.status === "rejected").length, 1);

    const otherScope = await db.orderIdempotencyKey.create({
      data: {
        scope: "ORDER_ITEM_ADD",
        requestKey: request.requestKey,
        requestFingerprint: "b".repeat(64),
      },
    });
    assert.equal(otherScope.orderId, null);
    assert.equal(await db.orderIdempotencyKey.count(), 3);
  });

  await context.test("openOrReuseRoomChargeOrder creates, links, and reuses one order", async () => {
    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: addHours(POS_NOON, 10),
      amount: 45_000,
    });
    const input = {
      rentalId: rental.id,
      createdInShiftId: base.shift.id,
      createdByEmployeeId: base.employee.id,
    };
    const created = await transaction((tx) => openOrReuseRoomChargeOrder(tx, input));
    assert.equal(created.status, "OPEN");
    assert.equal(created.roomCharge, 45_000);
    assert.equal(created.totalAmount, 45_000);
    const order = await db.order.findUniqueOrThrow({ where: { id: created.orderId } });
    assert.equal(order.serviceType, "STUDY_ROOM");
    assert.equal(order.roomRentalId, rental.id);
    const linked = await db.roomRental.findUniqueOrThrow({ where: { id: rental.id } });
    assert.equal(linked.roomChargeOrderId, created.orderId);
    const createdAudit = { action: "ORDER_CREATED" as const, entityKey: { path: "$.id", equals: created.orderId } };
    assert.equal(await db.auditLog.count({ where: createdAudit }), 1);

    const replay = await transaction((tx) => openOrReuseRoomChargeOrder(tx, input));
    assert.equal(replay.orderId, created.orderId);
    assert.equal(replay.totalAmount, 45_000);
    assert.equal(await db.auditLog.count({ where: createdAudit }), 1);

    const reuseRoom = await seedRoom(db, "P3", "POS room three");
    const reuseRental = await seedRental(db, {
      roomId: reuseRoom.id,
      checkedInAt: addHours(POS_NOON, 10),
      amount: 30_000,
    });
    const existing = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: reuseRental.id,
    });
    await seedOrderItem(db, {
      orderId: existing.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const reused = await transaction((tx) =>
      openOrReuseRoomChargeOrder(tx, { ...input, rentalId: reuseRental.id }),
    );
    assert.equal(reused.orderId, existing.id);
    assert.equal(reused.itemsAmount, 25_000);
    assert.equal(reused.roomCharge, 30_000);
    assert.equal(reused.totalAmount, 55_000);

    const paidRoom = await seedRoom(db, "P4", "POS room four");
    const paidRental = await seedRental(db, {
      roomId: paidRoom.id,
      checkedInAt: addHours(POS_NOON, 20),
      checkedOutAt: addHours(POS_NOON, 21),
      amount: 40_000,
    });
    const paidOrder = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: paidRental.id,
      status: "PAID",
      totalAmount: 40_000,
    });
    await linkRentalToOrder(db, paidRental.id, paidOrder.id);
    const closed = await transaction((tx) =>
      openOrReuseRoomChargeOrder(tx, { ...input, rentalId: paidRental.id }),
    );
    assert.equal(closed.orderId, paidOrder.id);
    assert.equal(closed.status, "PAID");
    assert.equal(closed.totalAmount, 40_000);
    const unchanged = await db.order.findUniqueOrThrow({ where: { id: paidOrder.id } });
    assert.equal(unchanged.totalAmount, 40_000);
  });

  await context.test("order detail reports the persisted three-source breakdown and line states", async () => {
    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: addHours(POS_NOON, 30),
      amount: 60_000,
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: rental.id,
      totalAmount: 175_000,
    });
    await linkRentalToOrder(db, rental.id, order.id);
    const pending = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 3,
      preparedQuantity: 2,
      unitPrice: 25_000,
      notes: "less ice",
    });
    const prepared = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      preparedQuantity: 2,
      unitPrice: 10_000,
    });
    const cancelled = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      cancelledQuantity: 1,
      unitPrice: 5_000,
    });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: order.id,
      amount: 20_000,
    });
    const collection = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 150_000,
      allocations: [
        { orderId: order.id, amount: 80_000 },
        { eventSurchargeId: surcharge.id, amount: 20_000 },
        { roomRentalId: rental.id, amount: 50_000 },
      ],
    });
    await db.refundRequest.create({
      data: {
        allocationId: collection.paymentAllocations[0].id,
        amount: 30_000,
        status: "COMPLETED",
        reason: "POS read refund",
      },
    });

    const response = await requestJson(
      http,
      "GET",
      `/api/v1/orders/${order.id}`,
      viewer.cookie,
    );
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const body = orderDto.parse(response.body);
    assert.equal(body.id, order.id);
    assert.equal(body.code, "DH" + String(order.id).padStart(3, "0"));
    assert.equal(body.serviceType, "STUDY_ROOM");
    assert.equal(body.status, "OPEN");
    assert.equal(body.diningTableId, null);
    assert.equal(body.roomRentalId, rental.id);
    assert.equal(body.createdInShiftId, base.shift.id);
    assert.equal(body.itemsAmount, 95_000);
    assert.equal(body.surchargeAmount, 20_000);
    assert.equal(body.roomCharge, 60_000);
    assert.equal(body.totalAmount, 175_000);
    assert.equal(body.paidAmount, 120_000);
    assert.equal(body.dueAmount, 55_000);
    assert.deepEqual(body.surcharges, [{ id: surcharge.id, amount: 20_000 }]);
    assert.deepEqual(body.roomCharges, [
      { rentalId: rental.id, roomId: base.room.id, amount: 60_000 },
    ]);
    assert.deepEqual(
      body.items.map((item) => item.id),
      [pending.id, prepared.id, cancelled.id],
    );

    const [pendingLine, preparedLine, cancelledLine] = body.items;
    assert.equal(pendingLine.menuItemName, "POS coffee");
    assert.equal(pendingLine.remainingQuantity, 1);
    assert.equal(pendingLine.status, "PENDING");
    assert.equal(pendingLine.lineTotal, 75_000);
    assert.equal(pendingLine.notes, "less ice");
    assert.equal(preparedLine.remainingQuantity, 0);
    assert.equal(preparedLine.status, "PREPARED");
    assert.equal(preparedLine.lineTotal, 20_000);
    assert.equal(cancelledLine.remainingQuantity, 0);
    assert.equal(cancelledLine.status, "CANCELLED");
    assert.equal(cancelledLine.lineTotal, 0);

    const persisted = await db.order.findUniqueOrThrow({
      where: { id: order.id },
    });
    assert.equal(persisted.totalAmount, body.totalAmount);
  });

  await context.test("fee-only and room-only orders report empty items with their amounts", async () => {
    const rental = await seedRental(db, {
      roomId: secondRoom.id,
      checkedInAt: addHours(POS_NOON, 50),
      amount: 45_000,
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: rental.id,
    });
    await linkRentalToOrder(db, rental.id, order.id);
    await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: order.id,
      amount: 30_000,
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 25_000,
      allocations: [{ orderId: order.id, amount: 25_000 }],
    });

    const response = await requestJson(
      http,
      "GET",
      `/api/v1/orders/${order.id}`,
      viewer.cookie,
    );
    assert.equal(response.status, 200);
    const body = orderDto.parse(response.body);
    assert.deepEqual(body.items, []);
    assert.equal(body.itemsAmount, 0);
    assert.equal(body.surchargeAmount, 30_000);
    assert.equal(body.roomCharge, 45_000);
    assert.equal(body.totalAmount, 75_000);
    assert.equal(body.paidAmount, 25_000);
    assert.equal(body.dueAmount, 50_000);
  });

  await context.test("open lookup finds the table's open order and ignores closed ones", async () => {
    const table = await seedDiningTable(db, {
      areaId: base.area.id,
      code: "R91",
    });
    await seedOrder(db, {
      shiftId: base.shift.id,
      diningTableId: table.id,
      status: "PAID",
      totalAmount: 10_000,
    });
    const open = await seedOrder(db, {
      shiftId: base.shift.id,
      diningTableId: table.id,
    });
    await seedOrderItem(db, {
      orderId: open.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });

    const found = await requestJson(
      http,
      "GET",
      `/api/v1/orders/open?tableId=${table.id}`,
      viewer.cookie,
    );
    assert.equal(found.status, 200);
    const foundBody = openOrderOutput.parse(found.body);
    assert.equal(foundBody.order?.id, open.id);
    assert.equal(foundBody.order?.serviceType, "DINE_IN");
    assert.equal(foundBody.order?.diningTableId, table.id);
    assert.deepEqual(
      foundBody.order?.items.map((item) => item.lineTotal),
      [25_000],
    );

    await db.order.update({ where: { id: open.id }, data: { status: "PAID" } });
    const settled = await requestJson(
      http,
      "GET",
      `/api/v1/orders/open?tableId=${table.id}`,
      viewer.cookie,
    );
    assert.equal(settled.status, 200);
    assert.deepEqual(settled.body, { order: null });

    const cancelledTable = await seedDiningTable(db, {
      areaId: base.area.id,
      code: "R92",
    });
    await seedOrder(db, {
      shiftId: base.shift.id,
      diningTableId: cancelledTable.id,
      status: "CANCELLED",
    });
    const cancelled = await requestJson(
      http,
      "GET",
      `/api/v1/orders/open?tableId=${cancelledTable.id}`,
      viewer.cookie,
    );
    assert.deepEqual(cancelled.body, { order: null });
  });

  await context.test("open lookup follows a transferred rental chain", async () => {
    const chainFromRoom = await seedRoom(db, "P8", "POS chain one");
    const chainToRoom = await seedRoom(db, "P9", "POS chain two");
    const chainFrom = await seedRental(db, {
      roomId: chainFromRoom.id,
      checkedInAt: addHours(POS_NOON, 60),
      checkedOutAt: addHours(POS_NOON, 61),
      amount: 50_000,
    });
    const chainTo = await seedRental(db, {
      roomId: chainToRoom.id,
      checkedInAt: addHours(POS_NOON, 61),
    });
    await db.auditLog.create({
      data: {
        action: "ROOM_MOVED",
        entityType: "RoomRental",
        entityKey: { id: chainTo.id },
        details: { oldRentalId: chainFrom.id, newRentalId: chainTo.id },
      },
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: chainFrom.id,
    });
    await linkRentalToOrder(db, chainFrom.id, order.id);

    const lookups = await Promise.all(
      [chainFrom.id, chainTo.id].map((rentalId) =>
        requestJson(
          http,
          "GET",
          `/api/v1/orders/open?rentalId=${rentalId}`,
          viewer.cookie,
        ),
      ),
    );
    for (const lookup of lookups) {
      assert.equal(lookup.status, 200);
      assert.equal(openOrderOutput.parse(lookup.body).order?.id, order.id);
    }

    await db.order.update({ where: { id: order.id }, data: { status: "PAID" } });
    const settled = await requestJson(
      http,
      "GET",
      `/api/v1/orders/open?rentalId=${chainTo.id}`,
      viewer.cookie,
    );
    assert.deepEqual(settled.body, { order: null });
  });

  await context.test("order reads enforce session, grant, and order existence", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id });
    const path = `/api/v1/orders/${order.id}`;

    const anonymous = await requestJson(http, "GET", path);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error.code, "SESSION_REQUIRED");

    const forbidden = await requestJson(http, "GET", path, floorViewer.cookie);
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.error.code, "FORBIDDEN");

    const missing = await requestJson(
      http,
      "GET",
      "/api/v1/orders/9999999",
      viewer.cookie,
    );
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "ORDER_NOT_FOUND");
  });

  await context.test("dine-in entry enforces session, grant, and an open shift", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "D01" });
    const body = {
      serviceType: "DINE_IN",
      diningTableId: table.id,
      lines: [],
    };

    const anonymous = await requestJson(http, "POST", "/api/v1/orders", undefined, body);
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error.code, "SESSION_REQUIRED");

    const forbidden = await requestJson(
      http,
      "POST",
      "/api/v1/orders",
      floorViewer.cookie,
      body,
    );
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.error.code, "FORBIDDEN");

    await db.cashierShift.update({
      where: { id: base.shift.id },
      data: { closedAt: new Date() },
    });
    try {
      const ordersBefore = await db.order.count();
      const closed = await requestJson(
        http,
        "POST",
        "/api/v1/orders",
        viewer.cookie,
        body,
      );
      assert.equal(closed.status, 409);
      assert.equal(closed.body.error.code, "SHIFT_NOT_OPEN");
      assert.equal(await db.order.count(), ordersBefore);
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: table.id } }))
          .occupancy,
        "VACANT",
      );
    } finally {
      await db.cashierShift.update({
        where: { id: base.shift.id },
        data: { closedAt: null },
      });
    }
  });

  await context.test("dine-in entry occupies the table, audits, and feeds the preparation queue", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "D02" });
    const response = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "DINE_IN",
      diningTableId: table.id,
      lines: [
        {
          menuItemId: base.menuItem.id,
          quantity: 2,
          notes: "no sugar",
        },
      ],
    });
    assert.equal(response.status, 201);
    const entry = orderEntryOutput.parse(response.body);
    assert.equal(entry.created, true);
    assert.equal(entry.order.code, "DH" + String(entry.order.id).padStart(3, "0"));
    assert.equal(entry.order.serviceType, "DINE_IN");
    assert.equal(entry.order.status, "OPEN");
    assert.equal(entry.order.diningTableId, table.id);
    assert.equal(entry.order.roomRentalId, null);
    assert.equal(entry.order.createdInShiftId, base.shift.id);
    assert.equal(entry.order.itemsAmount, 50_000);
    assert.equal(entry.order.totalAmount, 50_000);
    assert.equal(entry.order.items.length, 1);
    assert.equal(entry.order.items[0].unitPrice, 25_000);
    assert.equal(entry.order.items[0].quantity, 2);
    assert.equal(entry.order.items[0].notes, "no sugar");
    assert.equal(entry.order.items[0].status, "PENDING");

    const occupied = await db.diningTable.findUniqueOrThrow({
      where: { id: table.id },
    });
    assert.equal(occupied.occupancy, "OCCUPIED");

    const createdAudit = await readCreatedAudit(entry.order.id);
    assert.equal(createdAudit.employeeId, staffAccounts.cashier.id);
    const createdDetails = createdAudit.details;
    assert.equal(createdDetails.serviceType, "DINE_IN");
    assert.equal(createdDetails.diningTableId, table.id);
    assert.equal(createdDetails.createdInShiftId, base.shift.id);

    const changedAudit = await db.auditLog.findFirstOrThrow({
      where: {
        action: "ORDER_ITEMS_CHANGED",
        entityKey: { path: "$.id", equals: entry.order.id },
      },
      select: { details: true },
    });
    const changedDetails = auditOrderItemsChangedDetails.parse(
      changedAudit.details,
    );
    assert.equal(changedDetails.beforeLines?.length, 0);
    assert.equal(changedDetails.afterLines?.length, 1);
    assert.equal(changedDetails.addedLines?.length, 1);
    assert.equal(changedDetails.addedLines?.[0].unitPrice, 25_000);

    const preparation = await requestJson(
      http,
      "GET",
      `/api/v1/preparation-queue/${entry.order.id}`,
      viewer.cookie,
    );
    assert.equal(preparation.status, 200);
    assert.equal(preparation.body.orderId, entry.order.id);
    assert.equal(preparation.body.pendingUnits, 2);
    assert.equal(preparation.body.items[0].id, entry.order.items[0].id);
    assert.equal(
      preparation.body.items[0].createdAt,
      entry.order.items[0].createdAt,
    );
    assert.equal(preparation.body.items[0].status, "PENDING");
  });

  await context.test("dine-in entry reuses one open order and preserves earlier price snapshots", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "D03" });
    const first = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "DINE_IN",
      diningTableId: table.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
    });
    assert.equal(first.status, 201);
    const firstEntry = orderEntryOutput.parse(first.body);

    await db.menuItem.update({
      where: { id: base.menuItem.id },
      data: { unitPrice: 30_000 },
    });
    try {
      const second = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
        serviceType: "DINE_IN",
        diningTableId: table.id,
        lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
      });
      assert.equal(second.status, 200);
      const secondEntry = orderEntryOutput.parse(second.body);
      assert.equal(secondEntry.created, false);
      assert.equal(secondEntry.order.id, firstEntry.order.id);
      assert.deepEqual(
        secondEntry.order.items.map((item) => item.unitPrice),
        [25_000, 30_000],
      );
      assert.equal(secondEntry.order.items[0].id, firstEntry.order.items[0].id);
      assert.equal(secondEntry.order.itemsAmount, 55_000);
      assert.equal(secondEntry.order.totalAmount, 55_000);
      assert.equal(
        await db.order.count({
          where: { diningTableId: table.id, status: "OPEN" },
        }),
        1,
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            action: "ORDER_CREATED",
            entityKey: { path: "$.id", equals: firstEntry.order.id },
          },
        }),
        1,
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            action: "ORDER_ITEMS_CHANGED",
            entityKey: { path: "$.id", equals: firstEntry.order.id },
          },
        }),
        2,
      );
    } finally {
      await db.menuItem.update({
        where: { id: base.menuItem.id },
        data: { unitPrice: 25_000 },
      });
    }
  });

  await context.test("a paid table order is never modified and the next round opens a new order", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "D04" });
    const first = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "DINE_IN",
      diningTableId: table.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
    });
    assert.equal(first.status, 201);
    const paidId = orderEntryOutput.parse(first.body).order.id;
    await db.order.update({
      where: { id: paidId },
      data: { status: "PAID" },
    });

    const second = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "DINE_IN",
      diningTableId: table.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
    });
    assert.equal(second.status, 201);
    const nextEntry = orderEntryOutput.parse(second.body);
    assert.equal(nextEntry.created, true);
    assert.notEqual(nextEntry.order.id, paidId);
    assert.equal(nextEntry.order.status, "OPEN");
    assert.equal(nextEntry.order.totalAmount, 25_000);

    const paid = await db.order.findUniqueOrThrow({ where: { id: paidId } });
    assert.equal(paid.status, "PAID");
    assert.equal(paid.totalAmount, 25_000);
    assert.deepEqual(
      await db.order.findMany({
        where: { diningTableId: table.id, status: "OPEN" },
        select: { id: true },
      }),
      [{ id: nextEntry.order.id }],
    );
  });

  await context.test("an unsaleable menu item rolls the whole dine-in transaction back", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "D05" });
    try {
      await db.menuItem.update({
        where: { id: base.menuItem.id },
        data: { status: "OUT_OF_STOCK" },
      });
      await expectUnavailableItemRollsBack(
        http,
        viewer.cookie,
        db,
        table.id,
        base.menuItem.id,
      );

      await db.menuItem.update({
        where: { id: base.menuItem.id },
        data: { status: "DISCONTINUED" },
      });
      await expectUnavailableItemRollsBack(
        http,
        viewer.cookie,
        db,
        table.id,
        base.menuItem.id,
      );

      await db.menuItem.update({
        where: { id: base.menuItem.id },
        data: { status: "AVAILABLE", deletedAt: new Date() },
      });
      await expectUnavailableItemRollsBack(
        http,
        viewer.cookie,
        db,
        table.id,
        base.menuItem.id,
      );
    } finally {
      await db.menuItem.update({
        where: { id: base.menuItem.id },
        data: { status: "AVAILABLE", deletedAt: null },
      });
    }
  });

  await context.test("idempotent replay returns the original order and a changed payload conflicts", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "D06" });
    const body = {
      serviceType: "DINE_IN",
      diningTableId: table.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
      requestId: "dine-in-replay-0001",
    };
    const first = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, body);
    assert.equal(first.status, 201);
    const firstEntry = orderEntryOutput.parse(first.body);

    const replay = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, body);
    assert.equal(replay.status, 200);
    const replayEntry = orderEntryOutput.parse(replay.body);
    assert.equal(replayEntry.created, false);
    assert.equal(replayEntry.order.id, firstEntry.order.id);
    assert.equal(replayEntry.order.items.length, 1);
    assert.equal(replayEntry.order.totalAmount, 25_000);

    const conflict = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      ...body,
      lines: [{ menuItemId: base.menuItem.id, quantity: 2 }],
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, "ORDER_REQUEST_CONFLICT");
    assert.equal(
      await db.orderItem.count({ where: { orderId: firstEntry.order.id } }),
      1,
    );
    assert.equal(
      await db.orderIdempotencyKey.count({
        where: {
          scope: "ORDER_ENTRY",
          requestKey: "dine-in-replay-0001",
        },
      }),
      1,
    );
  });

  await context.test("concurrent identical request keys create one order and one line", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "D07" });
    const body = {
      serviceType: "DINE_IN",
      diningTableId: table.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
      requestId: "dine-in-replay-0002",
    };
    const [left, right] = await Promise.all([
      requestJson(http, "POST", "/api/v1/orders", viewer.cookie, body),
      requestJson(http, "POST", "/api/v1/orders", viewer.cookie, body),
    ]);
    const entries = expectRacedEntries(left, right);
    assert.equal(
      await db.order.count({
        where: { diningTableId: table.id, status: "OPEN" },
      }),
      1,
    );
    assert.equal(
      await db.orderItem.count({ where: { orderId: entries[0].order.id } }),
      1,
    );
    assert.equal(
      await db.orderIdempotencyKey.count({
        where: {
          scope: "ORDER_ENTRY",
          requestKey: "dine-in-replay-0002",
        },
      }),
      1,
    );
  });

  await context.test("concurrent dine-in submissions serialize on the table row lock", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "D08" });
    const body = {
      serviceType: "DINE_IN",
      diningTableId: table.id,
      lines: [],
    };
    const { first, second } = await raceDineInTableLock(
      http,
      viewer.cookie,
      secondViewer.cookie,
      table.id,
      body,
    );
    assert.equal(first.status, 201);
    assert.equal(second.status, 200);
    const firstEntry = orderEntryOutput.parse(first.body);
    const secondEntry = orderEntryOutput.parse(second.body);
    assert.equal(firstEntry.created, true);
    assert.equal(secondEntry.created, false);
    assert.equal(firstEntry.order.id, secondEntry.order.id);
    assert.deepEqual(
      await db.order.findMany({
        where: { diningTableId: table.id, status: "OPEN" },
        select: { id: true },
      }),
      [{ id: firstEntry.order.id }],
    );
  });

  await context.test("a fee-only dine-in order is valid and still occupies the table", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "D09" });
    const response = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "DINE_IN",
      diningTableId: table.id,
      lines: [],
    });
    assert.equal(response.status, 201);
    const entry = orderEntryOutput.parse(response.body);
    assert.deepEqual(entry.order.items, []);
    assert.equal(entry.order.itemsAmount, 0);
    assert.equal(entry.order.totalAmount, 0);
    assert.equal(
      (await db.diningTable.findUniqueOrThrow({ where: { id: table.id } }))
        .occupancy,
      "OCCUPIED",
    );
  });

  await context.test("missing, inactive, or deleted tables and areas write nothing", async () => {
    const ordersBefore = await db.order.count();

    const missing = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "DINE_IN",
      diningTableId: 9_999_999,
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "TABLE_NOT_FOUND");

    const inactive = await seedDiningTable(db, {
      areaId: base.area.id,
      code: "D10",
    });
    await db.diningTable.update({
      where: { id: inactive.id },
      data: { status: "INACTIVE" },
    });
    const inactiveResponse = await requestJson(
      http,
      "POST",
      "/api/v1/orders",
      viewer.cookie,
      { serviceType: "DINE_IN", diningTableId: inactive.id },
    );
    assert.equal(inactiveResponse.status, 422);
    assert.equal(inactiveResponse.body.error.code, "TABLE_UNAVAILABLE");

    const deleted = await seedDiningTable(db, {
      areaId: base.area.id,
      code: "D11",
    });
    await db.diningTable.update({
      where: { id: deleted.id },
      data: { deletedAt: new Date() },
    });
    const deletedResponse = await requestJson(
      http,
      "POST",
      "/api/v1/orders",
      viewer.cookie,
      { serviceType: "DINE_IN", diningTableId: deleted.id },
    );
    assert.equal(deletedResponse.status, 404);
    assert.equal(deletedResponse.body.error.code, "TABLE_NOT_FOUND");

    const inactiveArea = await db.serviceArea.create({
      data: { name: "Dine-in inactive area", kind: "ACOUSTIC", status: "INACTIVE" },
    });
    const inactiveAreaTable = await seedDiningTable(db, {
      areaId: inactiveArea.id,
      code: "D12",
    });
    const inactiveAreaResponse = await requestJson(
      http,
      "POST",
      "/api/v1/orders",
      viewer.cookie,
      { serviceType: "DINE_IN", diningTableId: inactiveAreaTable.id },
    );
    assert.equal(inactiveAreaResponse.status, 422);
    assert.equal(inactiveAreaResponse.body.error.code, "AREA_UNAVAILABLE");

    const deletedArea = await db.serviceArea.create({
      data: {
        name: "Dine-in deleted area",
        kind: "ACOUSTIC",
        status: "ACTIVE",
        deletedAt: new Date(),
      },
    });
    const deletedAreaTable = await seedDiningTable(db, {
      areaId: deletedArea.id,
      code: "D13",
    });
    const deletedAreaResponse = await requestJson(
      http,
      "POST",
      "/api/v1/orders",
      viewer.cookie,
      { serviceType: "DINE_IN", diningTableId: deletedAreaTable.id },
    );
    assert.equal(deletedAreaResponse.status, 422);
    assert.equal(deletedAreaResponse.body.error.code, "AREA_UNAVAILABLE");

    assert.equal(await db.order.count(), ordersBefore);
    // NOSONAR -- each occupancy read must observe the same committed test state.
    for (const tableId of [inactive.id, inactiveAreaTable.id, deletedAreaTable.id]) {
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: tableId } }))
          .occupancy,
        "VACANT",
      );
    }
  });

  await context.test("study-room entry attaches an order to the active rental and feeds the preparation queue", async () => {
    const room = await seedRoom(db, "S01", "POS study room");
    const rental = await seedRental(db, {
      roomId: room.id,
      checkedInAt: addHours(POS_NOON, 40),
    });
    const response = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "STUDY_ROOM",
      roomRentalId: rental.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 2, notes: "no ice" }],
    });
    assert.equal(response.status, 201);
    const entry = orderEntryOutput.parse(response.body);
    assert.equal(entry.created, true);
    assert.equal(entry.order.serviceType, "STUDY_ROOM");
    assert.equal(entry.order.diningTableId, null);
    assert.equal(entry.order.roomRentalId, rental.id);
    assert.equal(entry.order.createdInShiftId, base.shift.id);
    assert.equal(entry.order.itemsAmount, 50_000);
    assert.equal(entry.order.totalAmount, 50_000);
    assert.equal(entry.order.items[0].status, "PENDING");

    const stayed = await db.roomRental.findUniqueOrThrow({
      where: { id: rental.id },
    });
    assert.equal(stayed.checkedOutAt, null, "order entry must never check the rental out");

    const createdAudit = await readCreatedAudit(entry.order.id);
    assert.equal(createdAudit.employeeId, staffAccounts.cashier.id);
    const createdDetails = createdAudit.details;
    assert.equal(createdDetails.serviceType, "STUDY_ROOM");
    assert.equal(createdDetails.roomRentalId, rental.id);
    assert.equal(createdDetails.createdInShiftId, base.shift.id);

    const preparation = await requestJson(
      http,
      "GET",
      `/api/v1/preparation-queue/${entry.order.id}`,
      viewer.cookie,
    );
    assert.equal(preparation.status, 200);
    assert.equal(preparation.body.location, `${room.code} · ${room.name}`);
    assert.equal(preparation.body.pendingUnits, 2);
    assert.equal(preparation.body.items[0].id, entry.order.items[0].id);

    const added = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "STUDY_ROOM",
      roomRentalId: rental.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
    });
    assert.equal(added.status, 200);
    const addition = orderEntryOutput.parse(added.body);
    assert.equal(addition.created, false);
    assert.equal(addition.order.id, entry.order.id);
    assert.deepEqual(
      addition.order.items.map((item) => item.quantity),
      [2, 1],
    );
    assert.equal(addition.order.itemsAmount, 75_000);
    assert.equal(addition.order.totalAmount, 75_000);
    assert.equal(
      await db.order.count({ where: { roomRentalId: rental.id, status: "OPEN" } }),
      1,
    );
    assert.equal(
      await db.auditLog.count({
        where: {
          action: "ORDER_ITEMS_CHANGED",
          entityKey: { path: "$.id", equals: entry.order.id },
        },
      }),
      2,
    );
  });

  await context.test("study-room entry rejects a missing or checked-out rental without writing", async () => {
    const ordersBefore = await db.order.count();

    const missing = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "STUDY_ROOM",
      roomRentalId: 9_999_999,
    });
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "RENTAL_NOT_FOUND");

    const room = await seedRoom(db, "S02", "POS closed room");
    const checkedOut = await seedRental(db, {
      roomId: room.id,
      checkedInAt: addHours(POS_NOON, 50),
      checkedOutAt: addHours(POS_NOON, 51),
      amount: 50_000,
    });
    const closed = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "STUDY_ROOM",
      roomRentalId: checkedOut.id,
    });
    assert.equal(closed.status, 409);
    assert.equal(closed.body.error.code, "RENTAL_NOT_IN_USE");

    assert.equal(await db.order.count(), ordersBefore);
  });

  await context.test("study-room entry resolves a transfer chain to one open order", async () => {
    const fromRoom = await seedRoom(db, "S03", "POS transfer from");
    const toRoom = await seedRoom(db, "S04", "POS transfer to");
    const chainFrom = await seedRental(db, {
      roomId: fromRoom.id,
      checkedInAt: addHours(POS_NOON, 60),
      checkedOutAt: addHours(POS_NOON, 61),
      amount: 50_000,
    });
    const chainTo = await seedRental(db, {
      roomId: toRoom.id,
      checkedInAt: addHours(POS_NOON, 61),
    });
    await db.auditLog.create({
      data: {
        action: "ROOM_MOVED",
        entityType: "RoomRental",
        entityKey: { id: chainTo.id },
        details: { oldRentalId: chainFrom.id, newRentalId: chainTo.id },
      },
    });

    const first = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "STUDY_ROOM",
      roomRentalId: chainFrom.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
    });
    assert.equal(first.status, 201);
    const firstEntry = orderEntryOutput.parse(first.body);
    assert.equal(
      firstEntry.order.roomRentalId,
      chainTo.id,
      "a new order binds to the current rental of the chain",
    );

    const second = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "STUDY_ROOM",
      roomRentalId: chainTo.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
    });
    assert.equal(second.status, 200);
    const secondEntry = orderEntryOutput.parse(second.body);
    assert.equal(secondEntry.created, false);
    assert.equal(secondEntry.order.id, firstEntry.order.id);
    assert.equal(
      await db.order.count({
        where: { roomRentalId: { in: [chainFrom.id, chainTo.id] }, status: "OPEN" },
      }),
      1,
    );
  });

  await context.test("a paid study-room order is never modified and the next round opens a new order", async () => {
    const room = await seedRoom(db, "S05", "POS paid room");
    const rental = await seedRental(db, {
      roomId: room.id,
      checkedInAt: addHours(POS_NOON, 70),
    });
    const first = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "STUDY_ROOM",
      roomRentalId: rental.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
    });
    assert.equal(first.status, 201);
    const paidId = orderEntryOutput.parse(first.body).order.id;
    await db.order.update({ where: { id: paidId }, data: { status: "PAID" } });

    const second = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "STUDY_ROOM",
      roomRentalId: rental.id,
      lines: [],
    });
    assert.equal(second.status, 201);
    const nextEntry = orderEntryOutput.parse(second.body);
    assert.equal(nextEntry.created, true);
    assert.notEqual(nextEntry.order.id, paidId);
    assert.equal(nextEntry.order.status, "OPEN");
    assert.equal(nextEntry.order.roomRentalId, rental.id);

    const paid = await db.order.findUniqueOrThrow({ where: { id: paidId } });
    assert.equal(paid.status, "PAID");
    assert.equal(paid.totalAmount, 25_000);
    assert.deepEqual(
      await db.order.findMany({
        where: { roomRentalId: rental.id, status: "OPEN" },
        select: { id: true },
      }),
      [{ id: nextEntry.order.id }],
    );
  });

  await context.test("a zero-item study-room order is valid", async () => {
    const room = await seedRoom(db, "S06", "POS empty room");
    const rental = await seedRental(db, {
      roomId: room.id,
      checkedInAt: addHours(POS_NOON, 80),
    });
    const response = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "STUDY_ROOM",
      roomRentalId: rental.id,
      lines: [],
    });
    assert.equal(response.status, 201);
    const entry = orderEntryOutput.parse(response.body);
    assert.deepEqual(entry.order.items, []);
    assert.equal(entry.order.itemsAmount, 0);
    assert.equal(entry.order.roomCharge, 0);
    assert.equal(entry.order.totalAmount, 0);
    assert.equal(entry.order.roomRentalId, rental.id);
  });

  await context.test("study-room entry replays a request key and conflicts on a changed payload", async () => {
    const room = await seedRoom(db, "S07", "POS replay room");
    const rental = await seedRental(db, {
      roomId: room.id,
      checkedInAt: addHours(POS_NOON, 90),
    });
    const body = {
      serviceType: "STUDY_ROOM",
      roomRentalId: rental.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
      requestId: "study-replay-0001",
    };
    const first = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, body);
    assert.equal(first.status, 201);
    const firstEntry = orderEntryOutput.parse(first.body);

    const replay = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, body);
    assert.equal(replay.status, 200);
    const replayEntry = orderEntryOutput.parse(replay.body);
    assert.equal(replayEntry.created, false);
    assert.equal(replayEntry.order.id, firstEntry.order.id);
    assert.equal(replayEntry.order.items.length, 1);

    const conflict = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      ...body,
      lines: [{ menuItemId: base.menuItem.id, quantity: 2 }],
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, "ORDER_REQUEST_CONFLICT");
    assert.equal(
      await db.orderItem.count({ where: { orderId: firstEntry.order.id } }),
      1,
    );
  });

  await context.test("concurrent study-room submissions produce one open order", async () => {
    const room = await seedRoom(db, "S08", "POS race room");
    const rental = await seedRental(db, {
      roomId: room.id,
      checkedInAt: addHours(POS_NOON, 100),
    });
    const body = {
      serviceType: "STUDY_ROOM",
      roomRentalId: rental.id,
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
    };
    const [left, right] = await Promise.all([
      requestJson(http, "POST", "/api/v1/orders", viewer.cookie, body),
      requestJson(http, "POST", "/api/v1/orders", secondViewer.cookie, body),
    ]);
    const entries = expectRacedEntries(left, right);
    assert.equal(await db.order.count({ where: { roomRentalId: rental.id } }), 1);
    assert.equal(
      await db.orderItem.count({ where: { orderId: entries[0].order.id } }),
      2,
    );
  });

  await context.test("takeaway entry creates a standalone order without a table or rental", async () => {
    const response = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "TAKEAWAY",
      lines: [{ menuItemId: base.menuItem.id, quantity: 3 }],
      requestId: "takeaway-create-0001",
    });
    assert.equal(response.status, 201);
    const entry = orderEntryOutput.parse(response.body);
    assert.equal(entry.created, true);
    assert.equal(entry.order.serviceType, "TAKEAWAY");
    assert.equal(entry.order.diningTableId, null);
    assert.equal(entry.order.roomRentalId, null);
    assert.equal(entry.order.createdInShiftId, base.shift.id);
    assert.equal(entry.order.itemsAmount, 75_000);
    assert.equal(entry.order.totalAmount, 75_000);

    const createdAudit = await readCreatedAudit(entry.order.id);
    const createdDetails = createdAudit.details;
    assert.equal(createdDetails.serviceType, "TAKEAWAY");
    assert.equal(createdDetails.createdInShiftId, base.shift.id);

    const next = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      serviceType: "TAKEAWAY",
      lines: [],
      requestId: "takeaway-create-0002",
    });
    assert.equal(next.status, 201);
    assert.notEqual(
      orderEntryOutput.parse(next.body).order.id,
      entry.order.id,
      "every distinct request key is a new takeaway order",
    );
  });

  await context.test("takeaway entry replays a request key and conflicts on a changed payload", async () => {
    const body = {
      serviceType: "TAKEAWAY",
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
      requestId: "takeaway-replay-0001",
    };
    const first = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, body);
    assert.equal(first.status, 201);
    const firstEntry = orderEntryOutput.parse(first.body);

    const replay = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, body);
    assert.equal(replay.status, 200);
    const replayEntry = orderEntryOutput.parse(replay.body);
    assert.equal(replayEntry.created, false);
    assert.equal(replayEntry.order.id, firstEntry.order.id);
    assert.equal(replayEntry.order.items.length, 1);
    assert.equal(replayEntry.order.totalAmount, 25_000);

    const conflict = await requestJson(http, "POST", "/api/v1/orders", viewer.cookie, {
      ...body,
      lines: [{ menuItemId: base.menuItem.id, quantity: 2 }],
    });
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, "ORDER_REQUEST_CONFLICT");
    assert.equal(
      await db.orderItem.count({ where: { orderId: firstEntry.order.id } }),
      1,
    );
    assert.equal(
      await db.orderIdempotencyKey.count({
        where: { scope: "ORDER_ENTRY", requestKey: "takeaway-replay-0001" },
      }),
      1,
    );
  });

  await context.test("concurrent takeaway double submits create exactly one order", async () => {
    const gate: KeyInsertGate = createKeyInsertGate();
    const body = {
      serviceType: "TAKEAWAY",
      lines: [],
      requestId: "takeaway-race-0001",
    };
    const ordersBefore = await db.order.count();
    const [first, second] = await raceGatedWorkers({
      label: "takeaway double submit",
      arm: gate.arm,
      firstReached: gate.firstReached,
      contenderReached: gate.contenderReached,
      release: gate.release,
      startFirst: () =>
        requestJson(http, "POST", "/api/v1/orders", viewer.cookie, body),
      startSecond: () =>
        requestJson(http, "POST", "/api/v1/orders", secondViewer.cookie, body),
    });
    assert.equal(
      gate.matched(),
      2,
      "both workers must reach the idempotency key insert",
    );
    const entries = expectRacedEntries(first, second);
    assert.equal(entries[0].order.serviceType, "TAKEAWAY");
    assert.equal(await db.order.count(), ordersBefore + 1);
    assert.equal(
      await db.orderIdempotencyKey.count({
        where: { scope: "ORDER_ENTRY", requestKey: "takeaway-race-0001" },
      }),
      1,
    );
  });

  await context.test("add-on rounds append fresh lines and preserve earlier snapshots", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "A01" });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      diningTableId: table.id,
      totalAmount: 25_000,
    });
    const earlier = addHours(POS_NOON, -2);
    const earlierLine = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 3,
      preparedQuantity: 1,
      cancelledQuantity: 1,
      unitPrice: 25_000,
      notes: "first round",
    });
    await db.orderItem.update({
      where: { id: earlierLine.id },
      data: { createdAt: earlier },
    });

    await db.menuItem.update({
      where: { id: base.menuItem.id },
      data: { unitPrice: 30_000 },
    });
    let addedLineId: number;
    try {
      const response = await requestJson(
        http,
        "POST",
        `/api/v1/orders/${order.id}/items`,
        viewer.cookie,
        {
          lines: [{ menuItemId: base.menuItem.id, quantity: 2, notes: "second round" }],
          requestId: "add-round-0001",
        },
      );
      assert.equal(response.status, 201);
      assert.equal(
        response.headers.get("cache-control"),
        "private, no-store",
      );
      const body = orderItemsOutput.parse(response.body);
      assert.equal(body.order.id, order.id);
      assert.equal(body.order.status, "OPEN");
      assert.equal(body.order.items.length, 2);

      const [first, added] = body.order.items;
      assert.equal(first.id, earlierLine.id);
      assert.equal(first.unitPrice, 25_000, "the earlier round keeps its price snapshot");
      assert.equal(first.preparedQuantity, 1);
      assert.equal(first.cancelledQuantity, 1);
      assert.equal(first.remainingQuantity, 1);
      assert.equal(first.notes, "first round");
      assert.equal(first.createdAt, earlier.toISOString());

      assert.notEqual(added.id, earlierLine.id);
      assert.equal(added.menuItemId, base.menuItem.id);
      assert.equal(added.quantity, 2);
      assert.equal(added.unitPrice, 30_000, "the add-on round captures the current price");
      assert.equal(added.preparedQuantity, 0);
      assert.equal(added.cancelledQuantity, 0);
      assert.equal(added.remainingQuantity, 2);
      assert.equal(added.status, "PENDING");
      assert.equal(added.notes, "second round");
      addedLineId = added.id;

      // (3 - 1) * 25_000 + 2 * 30_000
      assert.equal(body.order.itemsAmount, 110_000);
      assert.equal(body.order.totalAmount, 110_000);
    } finally {
      await db.menuItem.update({
        where: { id: base.menuItem.id },
        data: { unitPrice: 25_000 },
      });
    }

    const persisted = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(persisted.totalAmount, 110_000);

    const changed = await db.auditLog.findFirstOrThrow({
      where: {
        action: "ORDER_ITEMS_CHANGED",
        entityKey: { path: "$.id", equals: order.id },
      },
      select: { employeeId: true, details: true },
    });
    assert.equal(changed.employeeId, staffAccounts.cashier.id);
    const details = auditOrderItemsChangedDetails.parse(changed.details);
    assert.equal(details.beforeLines?.length, 1);
    assert.equal(details.afterLines?.length, 2);
    assert.equal(details.addedLines?.length, 1);
    assert.equal(details.addedLines?.[0].id, addedLineId);
    assert.equal(details.addedLines?.[0].unitPrice, 30_000);
    assert.equal(details.beforeLines?.[0].preparedQuantity, 1);

    const preparation = await requestJson(
      http,
      "GET",
      `/api/v1/preparation-queue/${order.id}`,
      viewer.cookie,
    );
    assert.equal(preparation.status, 200);
    assert.equal(preparation.body.pendingUnits, 3);
    assert.equal(preparation.body.preparedUnits, 1);
    assert.deepEqual(
      preparation.body.items.map((item: { id: number }) => item.id),
      [earlierLine.id, addedLineId],
    );
    const [earlierQueued, addedQueued] = preparation.body.items;
    assert.equal(earlierQueued.createdAt, earlier.toISOString());
    assert.equal(preparation.body.oldestPendingAt, earlier.toISOString());
    assert.equal(addedQueued.status, "PENDING");
    assert.ok(
      addedQueued.createdAt > earlierQueued.createdAt,
      "the add-on line starts its own wait clock",
    );
  });

  await context.test("add-ons are refused on paid, cancelled, and missing orders", async () => {
    const keysBefore = await db.orderIdempotencyKey.count();
    const paid = await seedOrder(db, {
      shiftId: base.shift.id,
      status: "PAID",
      totalAmount: 25_000,
    });
    await seedOrderItem(db, {
      orderId: paid.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const paidResponse = await requestJson(
      http,
      "POST",
      `/api/v1/orders/${paid.id}/items`,
      viewer.cookie,
      { lines: [{ menuItemId: base.menuItem.id, quantity: 1 }], requestId: "add-paid-0001" },
    );
    assert.equal(paidResponse.status, 409);
    assert.equal(paidResponse.body.error.code, "ORDER_ALREADY_PAID");
    assert.match(paidResponse.body.error.message, /POST \/api\/v1\/orders/);
    assert.equal(await db.orderItem.count({ where: { orderId: paid.id } }), 1);
    assert.equal(
      (await db.order.findUniqueOrThrow({ where: { id: paid.id } })).totalAmount,
      25_000,
    );

    const cancelled = await seedOrder(db, {
      shiftId: base.shift.id,
      status: "CANCELLED",
    });
    const cancelledResponse = await requestJson(
      http,
      "POST",
      `/api/v1/orders/${cancelled.id}/items`,
      viewer.cookie,
      { lines: [{ menuItemId: base.menuItem.id, quantity: 1 }], requestId: "add-cancelled-0001" },
    );
    assert.equal(cancelledResponse.status, 409);
    assert.equal(cancelledResponse.body.error.code, "ORDER_NOT_OPEN");
    assert.equal(await db.orderItem.count({ where: { orderId: cancelled.id } }), 0);

    const missing = await requestJson(
      http,
      "POST",
      "/api/v1/orders/9999999/items",
      viewer.cookie,
      { lines: [{ menuItemId: base.menuItem.id, quantity: 1 }], requestId: "add-missing-0001" },
    );
    assert.equal(missing.status, 404);
    assert.equal(missing.body.error.code, "ORDER_NOT_FOUND");

    assert.equal(
      await db.orderIdempotencyKey.count(),
      keysBefore,
      "a refused add-on claims no request key",
    );
    assert.equal(
      await db.auditLog.count({
        where: { action: "ORDER_ITEMS_CHANGED", entityKey: { path: "$.id", equals: paid.id } },
      }),
      0,
    );
  });

  await context.test("an unsaleable add-on line rolls the whole round back", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id, totalAmount: 25_000 });
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    try {
      await db.menuItem.update({
        where: { id: base.menuItem.id },
        data: { status: "OUT_OF_STOCK" },
      });
      const response = await requestJson(
        http,
        "POST",
        `/api/v1/orders/${order.id}/items`,
        viewer.cookie,
        { lines: [{ menuItemId: base.menuItem.id, quantity: 2 }], requestId: "add-stock-0001" },
      );
      assert.equal(response.status, 409);
      assert.equal(response.body.error.code, "MENU_ITEM_UNAVAILABLE");
    } finally {
      await db.menuItem.update({
        where: { id: base.menuItem.id },
        data: { status: "AVAILABLE" },
      });
    }

    assert.equal(await db.orderItem.count({ where: { orderId: order.id } }), 1);
    const persisted = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(persisted.totalAmount, 25_000);
    assert.equal(
      await db.orderIdempotencyKey.count({
        where: { scope: `ORDER_ITEM_ADD:${order.id}` },
      }),
      0,
    );
    assert.equal(
      await db.auditLog.count({
        where: { action: "ORDER_ITEMS_CHANGED", entityKey: { path: "$.id", equals: order.id } },
      }),
      0,
    );
  });

  await context.test("add-on rounds require an open cashier shift", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id });
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    await db.cashierShift.update({
      where: { id: base.shift.id },
      data: { closedAt: new Date() },
    });
    try {
      const closed = await requestJson(
        http,
        "POST",
        `/api/v1/orders/${order.id}/items`,
        viewer.cookie,
        { lines: [{ menuItemId: base.menuItem.id, quantity: 1 }], requestId: "add-shift-0001" },
      );
      assert.equal(closed.status, 409);
      assert.equal(closed.body.error.code, "SHIFT_NOT_OPEN");
      assert.equal(await db.orderItem.count({ where: { orderId: order.id } }), 1);
      assert.equal(
        await db.orderIdempotencyKey.count({
          where: { scope: `ORDER_ITEM_ADD:${order.id}` },
        }),
        0,
      );
    } finally {
      await db.cashierShift.update({
        where: { id: base.shift.id },
        data: { closedAt: null },
      });
    }
  });

  await context.test("add-on rounds enforce session, grant, and shift order", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id });
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const body = {
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
      requestId: "add-auth-0001",
    };

    const anonymous = await requestJson(
      http,
      "POST",
      `/api/v1/orders/${order.id}/items`,
      undefined,
      body,
    );
    assert.equal(anonymous.status, 401);
    assert.equal(anonymous.body.error.code, "SESSION_REQUIRED");

    const forbidden = await requestJson(
      http,
      "POST",
      `/api/v1/orders/${order.id}/items`,
      floorViewer.cookie,
      body,
    );
    assert.equal(forbidden.status, 403);
    assert.equal(forbidden.body.error.code, "FORBIDDEN");
    assert.equal(await db.orderItem.count({ where: { orderId: order.id } }), 1);
  });

  await context.test("add-on replay returns the committed round and a changed payload conflicts", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id });
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const otherOrder = await seedOrder(db, { shiftId: base.shift.id });
    const body = {
      lines: [{ menuItemId: base.menuItem.id, quantity: 1 }],
      requestId: "add-replay-0001",
    };

    const first = await requestJson(
      http,
      "POST",
      `/api/v1/orders/${order.id}/items`,
      viewer.cookie,
      body,
    );
    assert.equal(first.status, 201);
    const firstResult = orderItemsOutput.parse(first.body);
    assert.equal(firstResult.order.items.length, 2);

    const replay = await requestJson(
      http,
      "POST",
      `/api/v1/orders/${order.id}/items`,
      viewer.cookie,
      body,
    );
    assert.equal(replay.status, 200);
    const replayResult = orderItemsOutput.parse(replay.body);
    assert.equal(replayResult.order.id, order.id);
    assert.equal(replayResult.order.items.length, 2);
    assert.equal(replayResult.order.totalAmount, 50_000);

    const conflict = await requestJson(
      http,
      "POST",
      `/api/v1/orders/${order.id}/items`,
      viewer.cookie,
      { ...body, lines: [{ menuItemId: base.menuItem.id, quantity: 2 }] },
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, "ORDER_REQUEST_CONFLICT");
    assert.equal(await db.orderItem.count({ where: { orderId: order.id } }), 2);

    const otherOrderResult = await requestJson(
      http,
      "POST",
      `/api/v1/orders/${otherOrder.id}/items`,
      viewer.cookie,
      body,
    );
    assert.equal(
      otherOrderResult.status,
      201,
      "the same request key on another order is an independent request",
    );
    assert.equal(
      orderItemsOutput.parse(otherOrderResult.body).order.items.length,
      1,
    );

    assert.equal(
      await db.orderIdempotencyKey.count({
        where: { scope: `ORDER_ITEM_ADD:${order.id}`, requestKey: "add-replay-0001" },
      }),
      1,
    );
    assert.equal(
      await db.orderIdempotencyKey.count({
        where: { scope: `ORDER_ITEM_ADD:${otherOrder.id}`, requestKey: "add-replay-0001" },
      }),
      1,
    );
  });

  await context.test("concurrent identical add-on submits append exactly one round", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id });
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const body = {
      lines: [{ menuItemId: base.menuItem.id, quantity: 2 }],
      requestId: "add-race-0001",
    };
    const [left, right] = await Promise.all([
      requestJson(http, "POST", `/api/v1/orders/${order.id}/items`, viewer.cookie, body),
      requestJson(
        http,
        "POST",
        `/api/v1/orders/${order.id}/items`,
        secondViewer.cookie,
        body,
      ),
    ]);
    assert.deepEqual(
      [left.status, right.status].sort((first, second) => first - second),
      [200, 201],
    );
    for (const response of [left, right]) {
      const presented = orderItemsOutput.parse(response.body);
      assert.equal(presented.order.id, order.id);
      assert.equal(presented.order.items.length, 2);
      assert.equal(presented.order.totalAmount, 75_000);
    }
    assert.equal(await db.orderItem.count({ where: { orderId: order.id } }), 2);
    assert.equal(
      await db.orderIdempotencyKey.count({
        where: { scope: `ORDER_ITEM_ADD:${order.id}`, requestKey: "add-race-0001" },
      }),
      1,
    );
    assert.equal(
      await db.auditLog.count({
        where: { action: "ORDER_ITEMS_CHANGED", entityKey: { path: "$.id", equals: order.id } },
      }),
      1,
    );
  });
});
