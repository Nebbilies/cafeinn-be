import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { collectionReportOutput } from "../src/modules/collection-refunds/collection-refunds.schema.ts";
import { ApiError } from "../src/common/api-error.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import {
  approveChargeAdjustment,
  rejectChargeAdjustment,
  requestChargeAdjustment,
} from "../src/modules/charge-adjustments/charge-adjustments.service.ts";
import { chargeAdjustmentCreationOutput } from "../src/modules/charge-adjustments/charge-adjustments.schema.ts";
import { chargeAdjustmentsTestDatabaseUrl } from "./support/charge-adjustments-test-database.ts";
import {
  clearTestDatabase,
  createGate,
  createRowLockProbe,
  login,
  requestJson,
  waitForLockPoint,
  withArmedTransactions,
} from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import {
  addHours,
  POS_NOON,
  REFUND_STAFF_PASSWORD,
  seedCollection,
  seedEventSurcharge,
  seedOrder,
  seedOrderLine,
  seedOrdersBase,
  seedRefundStaff,
  seedRental,
} from "./support/orders-fixture.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
process.env.DATABASE_URL = chargeAdjustmentsTestDatabaseUrl(
  process.env.CHARGE_ADJUSTMENTS_TEST_DATABASE_URL,
);

const db = getPrisma();
const adjustmentsPath = "/api/v1/charge-adjustments";

type OrdersBase = Awaited<ReturnType<typeof seedOrdersBase>>;

function armRowLockAfter(
  table: string,
  rowId: number,
  hold: () => Promise<void>,
) {
  return createRowLockProbe(table, rowId, {
    timing: "after",
    onHit: async (hit) => {
      if (hit === 1) await hold();
    },
  });
}

async function seedAdjustmentContext() {
  const base = await seedOrdersBase(db);
  const staff = await seedRefundStaff(db);
  return { base, staff };
}

/** An OPEN order with one priced line plus an event surcharge on it. */
async function seedSurchargeOrder(
  base: OrdersBase,
  surchargeAmount: number,
  quantity = 2,
  unitPrice = 25_000,
) {
  const { order } = await seedOrderLine(db, {
    shiftId: base.shift.id,
    menuItemId: base.menuItem.id,
    quantity,
    unitPrice,
  });
  const surcharge = await seedEventSurcharge(db, {
    areaId: base.area.id,
    orderId: order.id,
    amount: surchargeAmount,
  });
  await db.order.update({
    where: { id: order.id },
    data: { totalAmount: quantity * unitPrice + surchargeAmount },
  });
  return { order, surcharge };
}

function createAdjustment(
  base: string,
  cookie: string,
  body: Record<string, unknown>,
) {
  return requestJson(base, "POST", adjustmentsPath, cookie, body);
}

function decide(
  base: string,
  cookie: string,
  requestId: number,
  decision: "approve" | "reject",
  approvalBasis = "Manager reviewed the guest complaint.",
) {
  return requestJson(
    base,
    "POST",
    `${adjustmentsPath}/${requestId}/${decision}`,
    cookie,
    { approvalBasis },
  );
}

test.beforeEach(clearTestDatabase);
test.after(disconnectDatabase);

test("request creation validates one positive reduction on one payable source and replays its request key", async (context) => {
  const { base: seeded, staff } = await seedAdjustmentContext();
  const { order, surcharge } = await seedSurchargeOrder(seeded, 30_000);
  const closedRental = await seedRental(db, {
    roomId: seeded.room.id,
    checkedInAt: POS_NOON,
    checkedOutAt: addHours(POS_NOON, 1),
    amount: 50_000,
    roomChargeOrderId: order.id,
  });
  const openRental = await seedRental(db, {
    roomId: seeded.room.id,
    checkedInAt: POS_NOON,
  });
  const server = await serve(createApp(), context);
  const cashier = await login(server, "refund-cashier", REFUND_STAFF_PASSWORD);
  const manager = await login(server, "refund-manager", REFUND_STAFF_PASSWORD);

  const twoSources = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    roomRentalId: closedRental.id,
    reductionAmount: 5_000,
    reason: "Two sources",
  });
  assert.equal(twoSources.status, 400);
  assert.equal(twoSources.body.error.code, "INVALID_INPUT");

  const invalidBodies = [
    { reductionAmount: 5_000, reason: "No source" },
    { eventSurchargeId: surcharge.id, reductionAmount: 0, reason: "Zero" },
    { eventSurchargeId: surcharge.id, reductionAmount: 5_000, reason: "  " },
    { eventSurchargeId: surcharge.id, reductionAmount: 5_000 },
  ];
  const refused = await Promise.all(
    invalidBodies.map((body) => createAdjustment(server, cashier.cookie, body)),
  );
  refused.forEach((response, index) => {
    assert.equal(response.status, 400, JSON.stringify(invalidBodies[index]));
    assert.equal(response.body.error.code, "INVALID_INPUT");
  });

  const created = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 20_000,
    reason: "Guest was charged the surcharge twice.",
    requestKey: "adjustment-alpha",
  });
  assert.equal(created.status, 201);
  const request = chargeAdjustmentCreationOutput.parse(created.body);
  assert.equal(request.replayed, false);
  assert.equal(request.source, "EVENT_SURCHARGE");
  assert.equal(request.eventSurchargeId, surcharge.id);
  assert.equal(request.orderId, order.id);
  assert.equal(request.amount, 30_000);
  assert.equal(request.collectedAmount, 0);
  assert.equal(request.reductionAmount, 20_000);
  assert.equal(request.status, "PENDING_APPROVAL");
  assert.equal(request.requestedById, staff.cashier.id);
  assert.equal(request.requestedByName, staff.cashier.fullName);

  const replay = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 20_000,
    reason: "Guest was charged the surcharge twice.",
    requestKey: "adjustment-alpha",
  });
  assert.equal(replay.status, 200);
  const replayed = chargeAdjustmentCreationOutput.parse(replay.body);
  assert.equal(replayed.id, request.id);
  assert.equal(replayed.replayed, true);

  const conflicting = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 10_000,
    reason: "Guest was charged the surcharge twice.",
    requestKey: "adjustment-alpha",
  });
  assert.equal(conflicting.status, 409);
  assert.equal(
    conflicting.body.error.code,
    "CHARGE_ADJUSTMENT_REQUEST_CONFLICT",
  );

  const overReserved = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 20_000,
    reason: "Second waiver on the same surcharge.",
  });
  assert.equal(overReserved.status, 409);
  assert.equal(overReserved.body.error.code, "CHARGE_ADJUSTMENT_EXCEEDS_UNCOLLECTED");

  const remaining = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 10_000,
    reason: "Partial waiver of the remaining surcharge.",
  });
  assert.equal(remaining.status, 201);

  const missingSurcharge = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: 999_999,
    reductionAmount: 5_000,
    reason: "Unknown surcharge",
  });
  assert.equal(missingSurcharge.status, 404);
  assert.equal(missingSurcharge.body.error.code, "EVENT_SURCHARGE_NOT_FOUND");

  const missingRental = await createAdjustment(server, cashier.cookie, {
    roomRentalId: 999_999,
    reductionAmount: 5_000,
    reason: "Unknown rental",
  });
  assert.equal(missingRental.status, 404);
  assert.equal(missingRental.body.error.code, "RENTAL_NOT_FOUND");

  const unfinalized = await createAdjustment(server, cashier.cookie, {
    roomRentalId: openRental.id,
    reductionAmount: 5_000,
    reason: "Rental is still in use",
  });
  assert.equal(unfinalized.status, 409);
  assert.equal(unfinalized.body.error.code, "CHARGE_ADJUSTMENT_NOT_AVAILABLE");

  const roomWaiver = await createAdjustment(server, cashier.cookie, {
    roomRentalId: closedRental.id,
    reductionAmount: 50_000,
    reason: "Room air conditioning failed for the whole stay.",
  });
  assert.equal(roomWaiver.status, 201);

  const managerCreate = await createAdjustment(server, manager.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 1_000,
    reason: "Approver may not request",
  });
  assert.equal(managerCreate.status, 403);
  assert.equal(managerCreate.body.error.code, "FORBIDDEN");

  const cashierApprove = await decide(server, cashier.cookie, request.id, "approve");
  assert.equal(cashierApprove.status, 403);
  assert.equal(cashierApprove.body.error.code, "FORBIDDEN");

  const rows = await db.chargeAdjustmentRequest.findMany({
    orderBy: { id: "asc" },
  });
  assert.equal(rows.length, 3);
  assert.deepEqual(
    [...new Set(rows.map((row) => row.requestedById))],
    [staff.cashier.id],
  );
  assert.deepEqual(
    rows.map((row) => row.status),
    ["PENDING_APPROVAL", "PENDING_APPROVAL", "PENDING_APPROVAL"],
  );
  assert.equal(rows.filter((row) => row.roomRentalId !== null).length, 1);
});

test("approving a surcharge waiver recalculates the order, settles a covered order, and preserves attendance", async (context) => {
  const { base: seeded, staff } = await seedAdjustmentContext();
  const reportsRead = await db.permission.create({
    data: { code: "reports.read" },
  });
  const adminRole = await db.role.findUniqueOrThrow({ where: { name: "ADMIN" } });
  await db.rolePermission.create({
    data: { roleId: adminRole.id, permissionId: reportsRead.id },
  });
  const { order, surcharge } = await seedSurchargeOrder(seeded, 20_000);
  const partialCollection = await seedCollection(db, {
    shiftId: seeded.shift.id,
    amount: 50_000,
    allocations: [{ orderId: order.id, amount: 50_000 }],
  });
  await db.auditLog.create({
    data: {
      action: "PAYMENT_CONFIRMED",
      entityType: "PaymentTransaction",
      entityKey: { id: partialCollection.id },
      employeeId: staff.cashier.id,
      details: { fullyPaidOrderIds: [], paidItems: [] },
    },
  });
  const server = await serve(createApp(), context);
  const cashier = await login(server, "refund-cashier", REFUND_STAFF_PASSWORD);
  const manager = await login(server, "refund-manager", REFUND_STAFF_PASSWORD);

  const created = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 20_000,
    reason: "Guest disputed the event surcharge.",
    requestKey: "waiver-order-settle",
  });
  assert.equal(created.status, 201);
  const request = chargeAdjustmentCreationOutput.parse(created.body);
  assert.equal(request.collectedAmount, 0);

  const attendanceBefore = await db.eventAttendance.findMany({
    orderBy: { id: "asc" },
    select: { id: true, contactName: true },
  });
  const checkInBefore = await db.eventCheckIn.findMany({
    orderBy: { id: "asc" },
    select: { id: true, guestCount: true },
  });

  const missingBasis = await decide(server, manager.cookie, request.id, "approve", "");
  assert.equal(missingBasis.status, 400);
  assert.equal(missingBasis.body.error.code, "INVALID_INPUT");

  const approved = await decide(server, manager.cookie, request.id, "approve");
  assert.equal(approved.status, 200);
  const decided = chargeAdjustmentCreationOutput.parse({
    ...approved.body,
    replayed: false,
  });
  assert.equal(decided.status, "APPROVED");
  assert.equal(decided.amount, 0);
  assert.equal(decided.collectedAmount, 0);
  assert.equal(decided.reviewerId, staff.manager.id);
  assert.equal(decided.reviewerName, staff.manager.fullName);
  assert.equal(decided.approvalBasis, "Manager reviewed the guest complaint.");
  assert.ok(decided.reviewedAt);

  const waivedSurcharge = await db.eventSurcharge.findUniqueOrThrow({
    where: { id: surcharge.id },
  });
  assert.equal(waivedSurcharge.amount, 0);
  const settledOrder = await db.order.findUniqueOrThrow({
    where: { id: order.id },
  });
  assert.equal(settledOrder.totalAmount, 50_000);
  assert.equal(settledOrder.status, "PAID");

  assert.deepEqual(
    await db.eventAttendance.findMany({
      orderBy: { id: "asc" },
      select: { id: true, contactName: true },
    }),
    attendanceBefore,
  );
  assert.deepEqual(
    await db.eventCheckIn.findMany({
      orderBy: { id: "asc" },
      select: { id: true, guestCount: true },
    }),
    checkInBefore,
  );

  const audits = await db.auditLog.findMany({
    where: {
      action: "RECORD_UPDATED",
      entityType: "ChargeAdjustmentRequest",
      entityKey: { path: "$.id", equals: request.id },
    },
  });
  assert.equal(audits.length, 1);
  const details = audits[0]?.details as {
    reason: string;
    approvalBasis: string;
    before: { sourceAmount: number; status: string };
    after: { sourceAmount: number; status: string; orderTotalAmount: number };
  };
  assert.equal(details.reason, "Guest disputed the event surcharge.");
  assert.equal(details.approvalBasis, "Manager reviewed the guest complaint.");
  assert.deepEqual(details.before, {
    status: "PENDING_APPROVAL",
    sourceAmount: 20_000,
    orderStatus: "OPEN",
  });
  assert.equal(details.after.status, "APPROVED");
  assert.equal(details.after.sourceAmount, 0);
  assert.equal(details.after.orderTotalAmount, 50_000);
  assert.equal(audits[0]?.employeeId, staff.manager.id);

  // Collection-refund report recognizes the adjustment settlement and ranks the paid items.
  const reportRes = await requestJson(
    server,
    "GET",
    `/api/v1/collection-refund-reports?from=${encodeURIComponent(new Date(Date.now() - 2 * 3_600_000).toISOString())}&to=${encodeURIComponent(new Date(Date.now() + 2 * 3_600_000).toISOString())}&orderId=${order.id}`,
    manager.cookie,
  );
  assert.equal(reportRes.status, 200);
  const report = collectionReportOutput.parse(reportRes.body);
  assert.equal(report.dataStatus, "COMPLETE");
  assert.equal(report.summary.fullyCollectedOrderCount, 1);
  assert.equal(report.summary.partiallyCollectedOrderCount, 0);
  assert.equal(report.bestSellingItems.status, "COMPLETE");
  assert.deepEqual(report.bestSellingItems.items, [
    {
      menuItemId: seeded.menuItem.id,
      name: seeded.menuItem.name,
      quantity: 2,
      salesValue: "50000",
    },
  ]);

  const repeatedApprove = await decide(server, manager.cookie, request.id, "approve");
  assert.equal(repeatedApprove.status, 409);
  assert.equal(repeatedApprove.body.error.code, "CHARGE_ADJUSTMENT_NOT_PENDING");
  const lateReject = await decide(server, manager.cookie, request.id, "reject");
  assert.equal(lateReject.status, 409);
  const unchanged = await db.eventSurcharge.findUniqueOrThrow({
    where: { id: surcharge.id },
  });
  assert.equal(unchanged.amount, 0);
});

test("rejecting a waiver releases its reservation and leaves the source amount unchanged", async (context) => {
  const { base: seeded, staff } = await seedAdjustmentContext();
  const { surcharge } = await seedSurchargeOrder(seeded, 30_000);
  const server = await serve(createApp(), context);
  const cashier = await login(server, "refund-cashier", REFUND_STAFF_PASSWORD);
  const manager = await login(server, "refund-manager", REFUND_STAFF_PASSWORD);

  const created = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 30_000,
    reason: "Guest asked for a full waiver.",
    requestKey: "reject-full-waiver",
  });
  assert.equal(created.status, 201);
  const request = chargeAdjustmentCreationOutput.parse(created.body);

  const reserved = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 10_000,
    reason: "Discounted surcharge for the same guest.",
  });
  assert.equal(reserved.status, 409);
  assert.equal(reserved.body.error.code, "CHARGE_ADJUSTMENT_EXCEEDS_UNCOLLECTED");

  const rejected = await decide(server, manager.cookie, request.id, "reject");
  assert.equal(rejected.status, 200);
  const decision = chargeAdjustmentCreationOutput.parse({
    ...rejected.body,
    replayed: false,
  });
  assert.equal(decision.status, "REJECTED");
  assert.equal(decision.amount, 30_000);
  assert.equal(decision.reviewerId, staff.manager.id);
  assert.ok(decision.reviewedAt);

  const unchanged = await db.eventSurcharge.findUniqueOrThrow({
    where: { id: surcharge.id },
  });
  assert.equal(unchanged.amount, 30_000);

  const rejectAudits = await db.auditLog.findMany({
    where: {
      action: "RECORD_UPDATED",
      entityType: "ChargeAdjustmentRequest",
      entityKey: { path: "$.id", equals: request.id },
    },
  });
  assert.equal(rejectAudits.length, 1);
  const details = rejectAudits[0]?.details as {
    approvalBasis: string;
    after: { status: string };
  };
  assert.equal(details.after.status, "REJECTED");
  assert.equal(details.approvalBasis, "Manager reviewed the guest complaint.");

  const repeatedReject = await decide(server, manager.cookie, request.id, "reject");
  assert.equal(repeatedReject.status, 409);
  assert.equal(repeatedReject.body.error.code, "CHARGE_ADJUSTMENT_NOT_PENDING");
  const lateApprove = await decide(server, manager.cookie, request.id, "approve");
  assert.equal(lateApprove.status, 409);

  const released = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 20_000,
    reason: "Smaller discount after the waiver was rejected.",
  });
  assert.equal(released.status, 201);
});

test("a room-charge reduction rewrites only the amount and leaves the stay untouched", async (context) => {
  const { base: seeded } = await seedAdjustmentContext();
  const order = await seedOrder(db, {
    shiftId: seeded.shift.id,
    totalAmount: 50_000,
  });
  const rental = await seedRental(db, {
    roomId: seeded.room.id,
    checkedInAt: POS_NOON,
    checkedOutAt: addHours(POS_NOON, 2),
    amount: 50_000,
    roomChargeOrderId: order.id,
  });
  await db.roomRental.update({
    where: { id: rental.id },
    data: { readyConfirmedAt: addHours(POS_NOON, 2) },
  });
  const before = await db.roomRental.findUniqueOrThrow({
    where: { id: rental.id },
  });
  const server = await serve(createApp(), context);
  const cashier = await login(server, "refund-cashier", REFUND_STAFF_PASSWORD);
  const manager = await login(server, "refund-manager", REFUND_STAFF_PASSWORD);

  const created = await createAdjustment(server, cashier.cookie, {
    roomRentalId: rental.id,
    reductionAmount: 20_000,
    reason: "Room was unusable for the first hour.",
    requestKey: "room-reduction",
  });
  assert.equal(created.status, 201);
  const request = chargeAdjustmentCreationOutput.parse(created.body);
  assert.equal(request.source, "ROOM_RENTAL");
  assert.equal(request.amount, 50_000);

  const approved = await decide(server, manager.cookie, request.id, "approve");
  assert.equal(approved.status, 200);

  const after = await db.roomRental.findUniqueOrThrow({
    where: { id: rental.id },
  });
  assert.equal(after.amount, 30_000);
  assert.equal(after.checkedInAt.getTime(), before.checkedInAt.getTime());
  assert.equal(after.checkedOutAt?.getTime(), before.checkedOutAt?.getTime());
  assert.equal(
    after.expectedCheckoutAt.getTime(),
    before.expectedCheckoutAt.getTime(),
  );
  assert.equal(
    after.readyConfirmedAt?.getTime(),
    before.readyConfirmedAt?.getTime(),
  );
  assert.equal(after.hourlyRate, before.hourlyRate);

  const chargedOrder = await db.order.findUniqueOrThrow({
    where: { id: order.id },
  });
  assert.equal(chargedOrder.totalAmount, 30_000);
  assert.equal(chargedOrder.status, "OPEN");
});

test("approval refuses when a collection commits after the request locked the order", async (context) => {
  const { base: seeded } = await seedAdjustmentContext();
  const { order, surcharge } = await seedSurchargeOrder(seeded, 30_000);
  const server = await serve(createApp(), context);
  const cashier = await login(server, "refund-cashier", REFUND_STAFF_PASSWORD);
  const manager = await login(server, "refund-manager", REFUND_STAFF_PASSWORD);

  const created = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 30_000,
    reason: "Guest cancelled on the day of the event.",
    requestKey: "race-collection",
  });
  assert.equal(created.status, 201);
  const request = chargeAdjustmentCreationOutput.parse(created.body);

  const orderLocked = createGate();
  const releaseApproval = createGate();
  const probe = armRowLockAfter("orders", order.id, async () => {
    orderLocked.open();
    await releaseApproval.promise;
  });

  let approvalWorker: Promise<unknown> | undefined;
  try {
    await withArmedTransactions(probe.arm, async () => {
      approvalWorker = approveChargeAdjustment(manager.token, request.id, {
        approvalBasis: "Manager approved the waiver.",
      });
      await waitForLockPoint(orderLocked.promise, approvalWorker, "approval");
      // A separately committed collection lands after the approval locked the
      // order but before it re-verifies the adjusted amount.
      await seedCollection(db, {
        shiftId: seeded.shift.id,
        amount: 10_000,
        allocations: [{ eventSurchargeId: surcharge.id, amount: 10_000 }],
      });
      releaseApproval.open();
      await assert.rejects(
        approvalWorker,
        (error: unknown) =>
          error instanceof ApiError &&
          error.code === "CHARGE_ADJUSTMENT_EXCEEDS_UNCOLLECTED",
      );
    });
  } finally {
    releaseApproval.open();
    await Promise.allSettled([approvalWorker]);
  }

  assert.equal(probe.hits.count, 1);
  const unchangedSurcharge = await db.eventSurcharge.findUniqueOrThrow({
    where: { id: surcharge.id },
  });
  assert.equal(unchangedSurcharge.amount, 30_000);
  const pending = await db.chargeAdjustmentRequest.findUniqueOrThrow({
    where: { id: request.id },
  });
  assert.equal(pending.status, "PENDING_APPROVAL");
  const collected = await db.paymentTransaction.findMany({
    where: { kind: "COLLECTION", status: "SUCCEEDED" },
    include: { paymentAllocations: true },
  });
  assert.deepEqual(
    collected.flatMap((row) =>
      row.paymentAllocations.map((allocation) => allocation.eventSurchargeId),
    ),
    [surcharge.id],
  );

  const rejected = await rejectChargeAdjustment(manager.token, request.id, {
    approvalBasis: "The guest already paid part of the surcharge.",
  });
  assert.equal(rejected.status, "REJECTED");
  const stillBilled = await db.eventSurcharge.findUniqueOrThrow({
    where: { id: surcharge.id },
  });
  assert.equal(stillBilled.amount, 30_000);
});

test("two concurrent requests cannot reserve more than the uncollected due", async (context) => {
  const { base: seeded, staff } = await seedAdjustmentContext();
  const { order, surcharge } = await seedSurchargeOrder(seeded, 30_000);
  const salesRole = await db.role.findUniqueOrThrow({
    where: { name: "SALES_STAFF" },
  });
  const secondRequesterUsername = "refund-cashier-2";
  await db.employee.create({
    data: {
      fullName: "Second Refund Cashier",
      email: "refund-cashier-2@cafeinn.test",
      username: secondRequesterUsername,
      passwordHash: staff.cashier.passwordHash,
      status: "ACTIVE",
      employeeRoles: { create: [{ roleId: salesRole.id }] },
    },
  });
  const server = await serve(createApp(), context);
  const firstCashier = await login(server, "refund-cashier", REFUND_STAFF_PASSWORD);
  const secondCashier = await login(server, secondRequesterUsername, REFUND_STAFF_PASSWORD);

  const firstLocked = createGate();
  const secondAtOrderLock = createGate();
  const releaseFirst = createGate();
  const surchargeProbe = armRowLockAfter("event_surcharges", surcharge.id, async () => {
    firstLocked.open();
    await releaseFirst.promise;
  });
  const orderProbe = createRowLockProbe("orders", order.id, {
    timing: "before",
    onHit: (hit) => {
      if (hit === 2) secondAtOrderLock.open();
    },
  });
  const combinedArm = (tx: Parameters<typeof surchargeProbe.arm>[0]) =>
    orderProbe.arm(surchargeProbe.arm(tx));

  let firstWorker: Promise<unknown> | undefined;
  let secondWorker: Promise<unknown> | undefined;
  try {
    await withArmedTransactions(combinedArm, async () => {
      firstWorker = requestChargeAdjustment(firstCashier.token, {
        eventSurchargeId: surcharge.id,
        reductionAmount: 20_000,
        reason: "Concurrent waiver A",
        requestKey: "concurrent-adjust-a",
      });
      await waitForLockPoint(firstLocked.promise, firstWorker, "request A");
      secondWorker = requestChargeAdjustment(secondCashier.token, {
        eventSurchargeId: surcharge.id,
        reductionAmount: 20_000,
        reason: "Concurrent waiver B",
        requestKey: "concurrent-adjust-b",
      });
      await waitForLockPoint(secondAtOrderLock.promise, secondWorker, "request B");
      releaseFirst.open();
      await firstWorker;
      await assert.rejects(
        secondWorker,
        (error: unknown) =>
          error instanceof ApiError &&
          error.code === "CHARGE_ADJUSTMENT_EXCEEDS_UNCOLLECTED",
      );
    });
  } finally {
    releaseFirst.open();
    await Promise.allSettled([firstWorker, secondWorker]);
  }

  assert.ok(orderProbe.hits.count >= 2);
  assert.ok(surchargeProbe.hits.count >= 2);
  const rows = await db.chargeAdjustmentRequest.findMany({
    where: { eventSurchargeId: surcharge.id },
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.reductionAmount, 20_000);
});

test("reads page adjustment requests newest first and expose the reviewed decision", async (context) => {
  const { base: seeded } = await seedAdjustmentContext();
  const { order } = await seedSurchargeOrder(seeded, 30_000);
  const older = await seedEventSurcharge(db, {
    areaId: seeded.area.id,
    orderId: order.id,
    amount: 10_000,
  });
  const newer = await seedEventSurcharge(db, {
    areaId: seeded.area.id,
    orderId: order.id,
    amount: 12_000,
  });
  const server = await serve(createApp(), context);
  const cashier = await login(server, "refund-cashier", REFUND_STAFF_PASSWORD);
  const manager = await login(server, "refund-manager", REFUND_STAFF_PASSWORD);

  const first = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: older.id,
    reductionAmount: 10_000,
    reason: "Older waiver request",
    requestKey: "listed-first",
  });
  assert.equal(first.status, 201);
  const firstRequest = chargeAdjustmentCreationOutput.parse(first.body);
  const second = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: newer.id,
    reductionAmount: 12_000,
    reason: "Newer waiver request",
    requestKey: "listed-second",
  });
  assert.equal(second.status, 201);
  const secondRequest = chargeAdjustmentCreationOutput.parse(second.body);

  const pageOne = await requestJson(
    server,
    "GET",
    `${adjustmentsPath}?page=1&pageSize=1`,
    manager.cookie,
  );
  assert.equal(pageOne.status, 200);
  assert.equal(pageOne.body.pagination.totalItems, 2);
  assert.equal(pageOne.body.pagination.totalPages, 2);
  assert.equal(pageOne.body.items[0].id, secondRequest.id);

  const pageTwo = await requestJson(
    server,
    "GET",
    `${adjustmentsPath}?page=2&pageSize=1`,
    manager.cookie,
  );
  assert.equal(pageTwo.status, 200);
  assert.equal(pageTwo.body.items[0].id, firstRequest.id);
  assert.equal(pageTwo.body.items[0].requestedByName, "Orders refund-cashier");

  const detail = await requestJson(
    server,
    "GET",
    `${adjustmentsPath}/${firstRequest.id}`,
    cashier.cookie,
  );
  assert.equal(detail.status, 200);
  assert.equal(detail.body.source, "EVENT_SURCHARGE");
  assert.equal(detail.body.orderId, order.id);
  assert.equal(detail.body.amount, 10_000);
  assert.equal(detail.body.collectedAmount, 0);
  assert.equal(detail.body.reductionAmount, 10_000);
  assert.equal(detail.body.status, "PENDING_APPROVAL");

  const missing = await requestJson(
    server,
    "GET",
    `${adjustmentsPath}/999999`,
    manager.cookie,
  );
  assert.equal(missing.status, 404);
  assert.equal(missing.body.error.code, "CHARGE_ADJUSTMENT_NOT_FOUND");
});

test("approving an adjustment does not mark an order PAID when an over-collected item masks an uncollected source", async (context) => {
  const { base: seeded } = await seedAdjustmentContext();
  const { order, surcharge } = await seedSurchargeOrder(seeded, 30_000, 2, 25_000);
  // Over-collect ORDER_ITEMS by 15,000 while leaving the surcharge uncollected.
  await seedCollection(db, {
    shiftId: seeded.shift.id,
    amount: 65_000,
    allocations: [{ orderId: order.id, amount: 65_000 }],
  });
  const server = await serve(createApp(), context);
  const cashier = await login(server, "refund-cashier", REFUND_STAFF_PASSWORD);
  const manager = await login(server, "refund-manager", REFUND_STAFF_PASSWORD);

  const created = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: surcharge.id,
    reductionAmount: 15_000,
    reason: "Partial surcharge waiver leaves 15,000 due on surcharge.",
    requestKey: "partial-waiver-overcollected-items",
  });
  assert.equal(created.status, 201);
  const request = chargeAdjustmentCreationOutput.parse(created.body);

  const approved = await decide(server, manager.cookie, request.id, "approve");
  assert.equal(approved.status, 200);

  const updatedSurcharge = await db.eventSurcharge.findUniqueOrThrow({
    where: { id: surcharge.id },
  });
  assert.equal(updatedSurcharge.amount, 15_000);
  // Netted order total is 65,000 == paidAmount (65,000), but surcharge still owes 15,000.
  const storedOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
  assert.equal(storedOrder.totalAmount, 65_000);
  assert.equal(storedOrder.status, "OPEN");
});

test("rejects creating or approving charge adjustments on CANCELLED orders", async (context) => {
  const { base: seeded } = await seedAdjustmentContext();
  const { order: cancelledOrder, surcharge: cancelledSurcharge } =
    await seedSurchargeOrder(seeded, 30_000);
  await db.order.update({
    where: { id: cancelledOrder.id },
    data: { status: "CANCELLED" },
  });

  const { order: laterCancelledOrder, surcharge: pendingSurcharge } =
    await seedSurchargeOrder(seeded, 20_000);
  const server = await serve(createApp(), context);
  const cashier = await login(server, "refund-cashier", REFUND_STAFF_PASSWORD);
  const manager = await login(server, "refund-manager", REFUND_STAFF_PASSWORD);

  const createOnCancelled = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: cancelledSurcharge.id,
    reductionAmount: 10_000,
    reason: "Attempt on cancelled order",
  });
  assert.equal(createOnCancelled.status, 409);
  assert.equal(createOnCancelled.body.error.code, "ORDER_CANCELLED");

  const pendingCreated = await createAdjustment(server, cashier.cookie, {
    eventSurchargeId: pendingSurcharge.id,
    reductionAmount: 10_000,
    reason: "Created before order cancellation",
    requestKey: "before-order-cancel",
  });
  assert.equal(pendingCreated.status, 201);
  const pendingRequest = chargeAdjustmentCreationOutput.parse(pendingCreated.body);

  await db.order.update({
    where: { id: laterCancelledOrder.id },
    data: { status: "CANCELLED" },
  });

  const approveOnCancelled = await decide(
    server,
    manager.cookie,
    pendingRequest.id,
    "approve",
  );
  assert.equal(approveOnCancelled.status, 409);
  assert.equal(approveOnCancelled.body.error.code, "ORDER_CANCELLED");

  const unchanged = await db.eventSurcharge.findUniqueOrThrow({
    where: { id: pendingSurcharge.id },
  });
  assert.equal(unchanged.amount, 20_000);
  const stillPending = await db.chargeAdjustmentRequest.findUniqueOrThrow({
    where: { id: pendingRequest.id },
  });
  assert.equal(stillPending.status, "PENDING_APPROVAL");
});
