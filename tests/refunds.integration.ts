import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import {
  createRefundRequestOutput,
  itemCancellationOutput,
  orderCancellationOutput,
  refundExecutionOutput,
  refundRequestDto,
  refundRequestListOutput,
} from "../src/modules/refunds/refunds.schema.ts";
import { collectionReportOutput } from "../src/modules/collection-refunds/collection-refunds.schema.ts";
import { collectRevenueDeductions } from "../src/modules/profit-reports/profit-revenue-deductions.ts";
import { currentShiftOutput, handoverPreviewOutput, shiftCloseOutput } from "../src/modules/shifts/shifts.schema.ts";
import { vietnamDateRange } from "../src/common/utils/time-interval.ts";
import { createManualRefundRequest } from "../src/modules/refunds/refunds.requests.service.ts";
import { cancelOrderItem } from "../src/modules/refunds/refunds.service.ts";
import {
  createGate,
  createRowLockProbe,
  login,
  requestJson,
  waitForLockPoint,
  withArmedTransactions,
} from "./support/db-integration.ts";
import {
  itemCancellationPath,
  orderCancelPath,
  refundApprovePath,
  refundDetailPath,
  refundExecutePath,
  refundReconcilePath,
  refundRejectPath,
  REFUNDS_PATH as refundsPath,
} from "./support/http-contract.ts";
import { serve } from "./support/http-fixture.ts";
import {
  addHours,
  linkRentalToOrder,
  ORDERS_STAFF_PASSWORD,
  POS_NOON,
  REFUND_STAFF_PASSWORD,
  seedCashCollection,
  seedCollection,
  seedDiningTable,
  seedEventSurcharge,
  seedOrder,
  seedOrderItem,
  seedOrderLine,
  seedOrdersBase,
  seedOrderStaff,
  seedRefundStaff,
  seedRental,
  withClosedShift,
} from "./support/orders-fixture.ts";
import { refundsTestDatabaseUrl } from "./support/refunds-test-database.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
process.env.DATABASE_URL = refundsTestDatabaseUrl(
  process.env.REFUNDS_TEST_DATABASE_URL,
);

const db = getPrisma();

async function runSynchronizedRetryPair<T extends { replayed: boolean }>(
  table: string,
  rowId: number,
  label: string,
  runs: readonly [() => Promise<T>, () => Promise<T>],
): Promise<[T, T]> {
  const bothAtLock = createGate();
  const release = createGate();
  const probe = createRowLockProbe(table, rowId, {
    timing: "before",
    onHit: async (hit) => {
      if (hit === 2) bothAtLock.open();
      await release.promise;
    },
  });
  let first: Promise<T> | undefined;
  let second: Promise<T> | undefined;
  try {
    const pair = await withArmedTransactions(probe.arm, async () => {
      first = runs[0]();
      second = runs[1]();
      await waitForLockPoint(bothAtLock.promise, Promise.race([first, second]), label);
      release.open();
      return Promise.all([first, second]);
    });
    assert.equal(probe.hits.count, 2);
    assert.deepEqual(
      [pair[0].replayed, pair[1].replayed].toSorted((left, right) => Number(left) - Number(right)),
      [false, true],
    );
    return pair;
  } finally {
    release.open();
    await Promise.allSettled([first, second]);
  }
}

async function refundAudits(
  action:
    | "REFUND_REQUESTED"
    | "REFUND_APPROVED"
    | "REFUND_REJECTED"
    | "REFUND_COMPLETED"
    | "RECORD_UPDATED",
  refundId: number,
) {
  const rows = await db.auditLog.findMany({
    where: { action, entityType: "RefundRequest" },
    orderBy: { id: "asc" },
  });
  return rows.filter(
    (row) => (row.entityKey as { id?: number } | null)?.id === refundId,
  );
}

function auditDetails(row: { details: unknown }): Record<string, unknown> {
  assert.ok(row.details !== null && typeof row.details === "object");
  return row.details as Record<string, unknown>;
}

async function orderUpdatedAudits(orderId: number) {
  const rows = await db.auditLog.findMany({
    where: { action: "RECORD_UPDATED", entityType: "Order" },
    orderBy: { id: "asc" },
  });
  return rows.filter(
    (row) => (row.entityKey as { id?: number } | null)?.id === orderId,
  );
}

async function pendingUnitsForOrder(orderId: number, cookie: string, base: string) {
  const response = await requestJson(
    base,
    "GET",
    "/api/v1/preparation-queue?tab=pending&pageSize=50",
    cookie,
  );
  assert.equal(response.status, 200);
  const row = (response.body.items as { orderId: number; pendingUnits: number }[])
    .find((item) => item.orderId === orderId);
  return row?.pendingUnits ?? 0;
}

test("item and order cancellation contracts on isolated MariaDB", async (context) => {
  context.after(disconnectDatabase);
  assert.equal(await db.employee.count(), 0, "Use a newly migrated, empty test database.");
  const base = await seedOrdersBase(db);
  const staff = await seedOrderStaff(db);
  const refundStaff = await seedRefundStaff(db, { reuseOrderStaff: true });
  const reportsPerm = await db.permission.create({
    data: { code: "reports.read" },
  });
  const adminRole = await db.role.findUniqueOrThrow({ where: { name: "ADMIN" } });
  await db.rolePermission.create({
    data: { roleId: adminRole.id, permissionId: reportsPerm.id },
  });
  const server = await serve(createApp(), context);
  const cashier = await login(server, "orders-cashier", ORDERS_STAFF_PASSWORD);
  const floor = await login(server, "orders-floor", ORDERS_STAFF_PASSWORD);
  const requester = await login(server, "refund-cashier", REFUND_STAFF_PASSWORD);
  const approver = await login(server, "refund-manager", REFUND_STAFF_PASSWORD);

  await context.test("cancels part of an uncollected line, drops queue, preserves attached charges, and replays idempotently", async () => {
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      totalAmount: 180_000,
    });
    const line = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 4,
      unitPrice: 25_000,
      preparedQuantity: 1,
    });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: order.id,
      amount: 30_000,
    });
    const checkedOutAt = addHours(POS_NOON, 1);
    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
      checkedOutAt,
      amount: 50_000,
      roomChargeOrderId: order.id,
    });
    assert.equal(await pendingUnitsForOrder(order.id, cashier.cookie, server), 3);

    const body = { quantity: 2, reason: "  Guest cancelled  ", requestKey: "item-cancel-1" };
    const created = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      body,
    );
    assert.equal(created.status, 201);
    const result = itemCancellationOutput.parse(created.body);
    assert.equal(result.replayed, false);
    assert.deepEqual(result.refundRequests, []);
    assert.equal(result.cancellation.orderId, order.id);
    assert.equal(result.cancellation.orderItemId, line.id);
    assert.equal(result.cancellation.employeeId, staff.cashier.id);
    assert.equal(result.cancellation.quantity, 2);
    assert.equal(result.cancellation.reason, "Guest cancelled");
    assert.equal(result.item.quantity, 4);
    assert.equal(result.item.preparedQuantity, 1);
    assert.equal(result.item.cancelledQuantity, 2);
    assert.equal(result.item.remainingQuantity, 1);
    assert.equal(result.item.lineTotal, 50_000);
    assert.equal(result.order.itemsAmount, 50_000);
    assert.equal(result.order.surchargeAmount, 30_000);
    assert.equal(result.order.roomCharge, 50_000);
    assert.equal(result.order.totalAmount, 130_000);

    const storedLine = await db.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    assert.equal(storedLine.quantity, 4);
    assert.equal(storedLine.preparedQuantity, 1);
    assert.equal(storedLine.cancelledQuantity, 2);
    const storedOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(storedOrder.totalAmount, 130_000);
    assert.equal(storedOrder.status, "OPEN");
    const requests = await db.itemCancellationRequest.findMany({
      where: { orderItemId: line.id },
      orderBy: { id: "asc" },
    });
    assert.equal(requests.length, 1);
    const request = requests[0];
    assert.ok(request);
    assert.equal(request.employeeId, staff.cashier.id);
    assert.equal(request.quantity, 2);
    assert.equal(request.reason, "Guest cancelled");
    assert.equal(request.requestKey, "item-cancel-1");
    assert.match(request.requestFingerprint ?? "", /^[a-f0-9]{64}$/);
    const cancelledAudits = await db.auditLog.findMany({
      where: { action: "ITEM_CANCELLED" },
      orderBy: { id: "asc" },
    });
    assert.equal(cancelledAudits.length, 1);
    const auditRow = cancelledAudits[0];
    assert.ok(auditRow);
    assert.equal(auditRow.employeeId, staff.cashier.id);
    assert.equal((auditRow.entityKey as { id?: number } | null)?.id, request.id);
    const details = auditDetails(auditRow);
    assert.equal(details.orderId, order.id);
    assert.equal(details.orderItemId, line.id);
    assert.equal(details.quantity, 2);
    assert.equal(details.reason, "Guest cancelled");
    assert.deepEqual(details.before, { cancelledQuantity: 0, remainingQuantity: 3 });
    assert.deepEqual(details.after, { cancelledQuantity: 2, remainingQuantity: 1 });

    const storedSurcharge = await db.eventSurcharge.findUniqueOrThrow({ where: { id: surcharge.id } });
    assert.equal(storedSurcharge.amount, 30_000);
    const storedRental = await db.roomRental.findUniqueOrThrow({ where: { id: rental.id } });
    assert.equal(storedRental.amount, 50_000);
    assert.equal(storedRental.checkedOutAt?.getTime(), checkedOutAt.getTime());
    assert.equal(storedRental.roomChargeOrderId, order.id);
    assert.equal(await pendingUnitsForOrder(order.id, cashier.cookie, server), 1);

    const replay = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      body,
    );
    assert.equal(replay.status, 200);
    const replayed = itemCancellationOutput.parse(replay.body);
    assert.equal(replayed.replayed, true);
    assert.equal(replayed.cancellation.id, result.cancellation.id);
    assert.equal(replayed.item.cancelledQuantity, 2);
    assert.equal(replayed.order.totalAmount, 130_000);
    assert.equal(
      await db.itemCancellationRequest.count({ where: { orderItemId: line.id } }),
      1,
    );
    assert.equal(await db.auditLog.count({ where: { action: "ITEM_CANCELLED" } }), 1);

    const conflict = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { ...body, quantity: 1 },
    );
    assert.equal(conflict.status, 409);
    assert.equal(conflict.body.error.code, "ITEM_CANCELLATION_REQUEST_CONFLICT");

    const preparedPortion = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { quantity: 2, reason: "Prepared portion", requestKey: "item-cancel-prepared" },
    );
    assert.equal(preparedPortion.status, 409);
    assert.equal(preparedPortion.body.error.code, "ITEM_CANCEL_EXCEEDS_REMAINING");
    const unchanged = await db.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    assert.equal(unchanged.cancelledQuantity, 2);
    assert.equal(
      await db.itemCancellationRequest.count({ where: { orderItemId: line.id } }),
      1,
    );
  });

  await context.test("rejects over-cancel beyond ordered minus prepared and cancelled quantities", async () => {
    const { order, line } = await seedOrderLine(db, {
      shiftId: base.shift.id,
      menuItemId: base.menuItem.id,
      quantity: 3,
      unitPrice: 20_000,
      preparedQuantity: 1,
    });
    const overCancel = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { quantity: 3, reason: "Too many", requestKey: "over-cancel-1" },
    );
    assert.equal(overCancel.status, 409);
    assert.equal(overCancel.body.error.code, "ITEM_CANCEL_EXCEEDS_REMAINING");

    const allowed = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { quantity: 2, reason: "Remaining two", requestKey: "over-cancel-2" },
    );
    assert.equal(allowed.status, 201);
    const result = itemCancellationOutput.parse(allowed.body);
    assert.equal(result.item.cancelledQuantity, 2);
    assert.equal(result.item.remainingQuantity, 0);
    assert.equal(result.order.totalAmount, 20_000);

    const exhausted = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { quantity: 1, reason: "None left", requestKey: "over-cancel-3" },
    );
    assert.equal(exhausted.status, 409);
    assert.equal(exhausted.body.error.code, "ITEM_CANCEL_EXCEEDS_REMAINING");
    const stored = await db.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    assert.equal(stored.quantity, 3);
    assert.equal(stored.preparedQuantity, 1);
    assert.equal(stored.cancelledQuantity, 2);
    assert.equal(await db.itemCancellationRequest.count({ where: { orderItemId: line.id } }), 1);
  });

  await context.test("cancels an uncollected order, audits status change, and clears the open-order table blocker without releasing the table", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "C1" });
    await db.diningTable.update({
      where: { id: table.id },
      data: { occupancy: "OCCUPIED" },
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      diningTableId: table.id,
      totalAmount: 25_000,
    });
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });

    const blocked = await requestJson(
      server,
      "POST",
      `/api/v1/tables/${table.id}/release`,
      cashier.cookie,
    );
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, "TABLE_HAS_OPEN_ORDER");

    const cancelled = await requestJson(
      server,
      "POST",
      orderCancelPath(order.id),
      cashier.cookie,
      { reason: "  Guest walked out  " },
    );
    assert.equal(cancelled.status, 200);
    const result = orderCancellationOutput.parse(cancelled.body);
    assert.equal(result.orderId, order.id);
    assert.equal(result.status, "CANCELLED");
    assert.equal(result.reason, "Guest walked out");

    const storedOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(storedOrder.status, "CANCELLED");
    const storedTable = await db.diningTable.findUniqueOrThrow({ where: { id: table.id } });
    assert.equal(storedTable.occupancy, "OCCUPIED", "order cancellation must not release the table");
    const storedShift = await db.cashierShift.findUniqueOrThrow({ where: { id: base.shift.id } });
    assert.equal(storedShift.closedAt, null, "order cancellation must not close the shift");

    const audits = await orderUpdatedAudits(order.id);
    assert.equal(audits.length, 1);
    const auditRow = audits[0];
    assert.ok(auditRow);
    assert.equal(auditRow.employeeId, staff.cashier.id);
    const details = auditDetails(auditRow);
    assert.equal(details.reason, "Guest walked out");
    assert.deepEqual(details.before, { status: "OPEN" });
    assert.deepEqual(details.after, { status: "CANCELLED" });

    const repeat = await requestJson(
      server,
      "POST",
      orderCancelPath(order.id),
      cashier.cookie,
      { reason: "Again" },
    );
    assert.equal(repeat.status, 409);
    assert.equal(repeat.body.error.code, "ORDER_CANCELLED");

    const released = await requestJson(
      server,
      "POST",
      `/api/v1/tables/${table.id}/release`,
      cashier.cookie,
    );
    assert.equal(released.status, 204);
    const releasedTable = await db.diningTable.findUniqueOrThrow({ where: { id: table.id } });
    assert.equal(releasedTable.occupancy, "VACANT");
  });

  await context.test("settles a partially paid dine-in order when cancelling the remaining unpaid item and allows explicit table release", async () => {
    const table = await seedDiningTable(db, { areaId: base.area.id, code: "C2" });
    await db.diningTable.update({
      where: { id: table.id },
      data: { occupancy: "OCCUPIED" },
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      diningTableId: table.id,
      totalAmount: 50_000,
    });
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
      preparedQuantity: 1,
    });
    const unpaidLine = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const partialCollection = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 25_000,
      allocations: [{ orderId: order.id, amount: 25_000 }],
    });
    const collectedAt = addHours(new Date(), -26);
    await db.paymentTransaction.update({
      where: { id: partialCollection.id },
      data: { createdAt: collectedAt },
    });
    await db.auditLog.create({
      data: {
        action: "PAYMENT_CONFIRMED",
        entityType: "PaymentTransaction",
        entityKey: { id: partialCollection.id },
        employeeId: base.employee.id,
        createdAt: collectedAt,
        details: { fullyPaidOrderIds: [], paidItems: [] },
      },
    });

    const blocked = await requestJson(
      server,
      "POST",
      `/api/v1/tables/${table.id}/release`,
      cashier.cookie,
    );
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, "TABLE_HAS_OPEN_ORDER");

    const cancelled = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, unpaidLine.id),
      cashier.cookie,
      { quantity: 1, reason: "Unpaid item removed", requestKey: "partial-settle-1" },
    );
    assert.equal(cancelled.status, 201);
    const result = itemCancellationOutput.parse(cancelled.body);
    assert.equal(result.order.status, "PAID");
    assert.equal(result.order.totalAmount, 25_000);
    assert.equal(result.order.paidAmount, 25_000);
    assert.equal(result.order.dueAmount, 0);

    const storedOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(storedOrder.status, "PAID");
    assert.equal(storedOrder.totalAmount, 25_000);

    const released = await requestJson(
      server,
      "POST",
      `/api/v1/tables/${table.id}/release`,
      cashier.cookie,
    );
    assert.equal(released.status, 204);
    const storedTable = await db.diningTable.findUniqueOrThrow({ where: { id: table.id } });
    assert.equal(storedTable.occupancy, "VACANT");

    // Collection-refund report classifies the order as fully collected and ranks the surviving sold item.
    const fromIso = addHours(collectedAt, -1).toISOString();
    const toIso = new Date(Date.now() + 2 * 3_600_000).toISOString();
    const reportRes = await requestJson(
      server,
      "GET",
      `/api/v1/collection-refund-reports?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&orderId=${order.id}`,
      approver.cookie,
    );
    assert.equal(reportRes.status, 200);
    const report = collectionReportOutput.parse(reportRes.body);
    assert.equal(report.dataStatus, "COMPLETE");
    assert.equal(report.summary.fullyCollectedOrderCount, 1);
    assert.equal(report.summary.partiallyCollectedOrderCount, 0);
    assert.equal(report.bestSellingItems.status, "COMPLETE");
    assert.deepEqual(report.bestSellingItems.items, [
      {
        menuItemId: base.menuItem.id,
        name: base.menuItem.name,
        quantity: 1,
        salesValue: "25000",
      },
    ]);

    const settlementOnlyQuery = new URLSearchParams({
      from: addHours(new Date(), -1).toISOString(),
      to: toIso,
      orderId: String(order.id),
    });
    const settlementOnly = await requestJson(
      server, "GET", `/api/v1/collection-refund-reports?${settlementOnlyQuery}`, approver.cookie,
    );
    assert.equal(settlementOnly.status, 200);
    const laterReport = collectionReportOutput.parse(settlementOnly.body);
    assert.equal(laterReport.summary.collected, "0");
    assert.deepEqual(laterReport.bestSellingItems, report.bestSellingItems);
  });

  await context.test("refunds an overpayment from pre-settlement cancellation without deducting a sale", async () => {
    const cancelledMenuItem = await db.menuItem.create({
      data: {
        name: "Cancelled tea",
        unitPrice: 25_000,
        status: "AVAILABLE",
        categoryId: base.menuItem.categoryId,
      },
    });
    const order = await seedOrder(db, { shiftId: base.shift.id, totalAmount: 50_000 });
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const cancelledLine = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: cancelledMenuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const collected = await requestJson(
      server, "POST", `/api/v1/orders/${order.id}/payments/cash`, requester.cookie,
      {
        amount: 40_000,
        cashTendered: 40_000,
        allocations: [{ orderId: order.id, amount: 40_000 }],
        requestKey: "collect-before-cancellation",
      },
    );
    assert.equal(collected.status, 201);

    const cancelled = await requestJson(
      server, "POST", itemCancellationPath(order.id, cancelledLine.id), requester.cookie,
      { quantity: 1, reason: "Guest cancelled the tea" },
    );
    assert.equal(cancelled.status, 201);
    const result = itemCancellationOutput.parse(cancelled.body);
    assert.equal(result.order.status, "PAID");
    assert.equal(result.refundRequests.length, 1);
    const [refund] = result.refundRequests;
    assert.ok(refund);
    assert.equal(refund.amount, 15_000);
    const approved = await requestJson(server, "POST", refundApprovePath(refund.id), approver.cookie, {
      approvalBasis: "Verified the collection and cancellation",
    });
    assert.equal(approved.status, 200);
    const executed = await requestJson(server, "POST", refundExecutePath(refund.id), requester.cookie, {});
    assert.equal(executed.status, 201);

    const query = new URLSearchParams({
      from: addHours(new Date(), -1).toISOString(),
      to: addHours(new Date(), 1).toISOString(),
      orderId: String(order.id),
    });
    const response = await requestJson(
      server, "GET", `/api/v1/collection-refund-reports?${query}`, approver.cookie,
    );
    assert.equal(response.status, 200);
    const report = collectionReportOutput.parse(response.body);
    assert.equal(report.summary.net, "25000");
    assert.equal(report.bestSellingItems.status, "COMPLETE");
    assert.deepEqual(report.bestSellingItems.items, [{
      menuItemId: base.menuItem.id,
      name: base.menuItem.name,
      quantity: 1,
      salesValue: "25000",
    }]);
    assert.deepEqual(refund.returnedItems, []);
  });

  await context.test("refuses whole-order cancellation when an unpaid surcharge or finalized room charge is attached", async () => {
    const surchargeOrder = await seedOrder(db, {
      shiftId: base.shift.id,
      totalAmount: 30_000,
    });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: surchargeOrder.id,
      amount: 30_000,
    });
    const surchargeCancel = await requestJson(
      server,
      "POST",
      orderCancelPath(surchargeOrder.id),
      cashier.cookie,
      { reason: "Has unpaid surcharge" },
    );
    assert.equal(surchargeCancel.status, 409);
    assert.equal(surchargeCancel.body.error.code, "ORDER_HAS_NON_ITEM_CHARGES");
    const storedSurchargeOrder = await db.order.findUniqueOrThrow({
      where: { id: surchargeOrder.id },
    });
    assert.equal(storedSurchargeOrder.status, "OPEN");
    assert.equal(storedSurchargeOrder.totalAmount, 30_000);
    assert.equal((await orderUpdatedAudits(surchargeOrder.id)).length, 0);
    assert.equal(
      await db.itemCancellationRequest.count({ where: { orderItem: { orderId: surchargeOrder.id } } }),
      0,
    );
    assert.equal((await db.eventSurcharge.findUniqueOrThrow({ where: { id: surcharge.id } })).amount, 30_000);

    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
      checkedOutAt: addHours(POS_NOON, 1),
      amount: 50_000,
    });
    const roomOrder = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: rental.id,
      totalAmount: 50_000,
    });
    await linkRentalToOrder(db, rental.id, roomOrder.id);
    const roomCancel = await requestJson(
      server,
      "POST",
      orderCancelPath(roomOrder.id),
      cashier.cookie,
      { reason: "Has finalized room charge" },
    );
    assert.equal(roomCancel.status, 409);
    assert.equal(roomCancel.body.error.code, "ORDER_HAS_NON_ITEM_CHARGES");
    assert.equal((await db.order.findUniqueOrThrow({ where: { id: roomOrder.id } })).status, "OPEN");
    const storedRental = await db.roomRental.findUniqueOrThrow({ where: { id: rental.id } });
    assert.equal(storedRental.amount, 50_000);
    assert.equal(storedRental.roomChargeOrderId, roomOrder.id);
    assert.equal((await orderUpdatedAudits(roomOrder.id)).length, 0);
  });

  await context.test("refuses whole-order cancellation when any item is prepared", async () => {
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      totalAmount: 50_000,
    });
    const preparedLine = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 25_000,
      preparedQuantity: 1,
    });
    const refused = await requestJson(
      server,
      "POST",
      orderCancelPath(order.id),
      cashier.cookie,
      { reason: "Prepared item present" },
    );
    assert.equal(refused.status, 409);
    assert.equal(refused.body.error.code, "ORDER_HAS_PREPARED_ITEMS");
    const storedOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(storedOrder.status, "OPEN");
    assert.equal(storedOrder.totalAmount, 50_000);
    const storedLine = await db.orderItem.findUniqueOrThrow({ where: { id: preparedLine.id } });
    assert.equal(storedLine.cancelledQuantity, 0);
    assert.equal(
      await db.itemCancellationRequest.count({ where: { orderItemId: preparedLine.id } }),
      0,
    );
    assert.equal((await orderUpdatedAudits(order.id)).length, 0);
  });

  await context.test("cancelling an unpaid order zeros out unserved items, records cancellations, and clears the preparation queue", async () => {
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      totalAmount: 70_000,
    });
    const firstLine = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 20_000,
    });
    const secondLine = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 30_000,
    });
    assert.equal(await pendingUnitsForOrder(order.id, cashier.cookie, server), 3);

    const cancelled = await requestJson(
      server,
      "POST",
      orderCancelPath(order.id),
      cashier.cookie,
      { reason: "Guest abandoned order" },
    );
    assert.equal(cancelled.status, 200);
    assert.equal(orderCancellationOutput.parse(cancelled.body).status, "CANCELLED");

    const storedOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(storedOrder.status, "CANCELLED");
    assert.equal(storedOrder.totalAmount, 0);
    for (const line of [firstLine, secondLine]) {
      const storedLine = await db.orderItem.findUniqueOrThrow({ where: { id: line.id } });
      assert.equal(storedLine.cancelledQuantity, storedLine.quantity);
    }
    const requests = await db.itemCancellationRequest.findMany({
      where: { orderItem: { orderId: order.id } },
      orderBy: { orderItemId: "asc" },
    });
    assert.equal(requests.length, 2);
    assert.deepEqual(
      requests.map((row) => ({ orderItemId: row.orderItemId, quantity: row.quantity })),
      [
        { orderItemId: firstLine.id, quantity: firstLine.quantity },
        { orderItemId: secondLine.id, quantity: secondLine.quantity },
      ],
    );
    for (const row of requests) {
      assert.equal(row.employeeId, staff.cashier.id);
      assert.equal(row.reason, "Guest abandoned order");
      assert.equal(row.requestKey, null);
    }
    assert.equal(await pendingUnitsForOrder(order.id, cashier.cookie, server), 0);
    const audits = await orderUpdatedAudits(order.id);
    assert.equal(audits.length, 1);
    assert.equal(audits[0]!.employeeId, staff.cashier.id);
  });

  await context.test("cancels a study-room order without ending the active rental", async () => {
    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
    });
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      roomRentalId: rental.id,
      totalAmount: 25_000,
    });
    await linkRentalToOrder(db, rental.id, order.id);
    await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const cancelled = await requestJson(
      server,
      "POST",
      orderCancelPath(order.id),
      cashier.cookie,
      { reason: "Room order abandoned" },
    );
    assert.equal(cancelled.status, 200);
    assert.equal(orderCancellationOutput.parse(cancelled.body).status, "CANCELLED");
    const storedRental = await db.roomRental.findUniqueOrThrow({ where: { id: rental.id } });
    assert.equal(storedRental.checkedOutAt, null, "order cancellation must not end the rental");
    assert.equal(storedRental.amount, null);
    assert.equal(storedRental.roomChargeOrderId, order.id);
    const storedShift = await db.cashierShift.findUniqueOrThrow({ where: { id: base.shift.id } });
    assert.equal(storedShift.closedAt, null);
  });

  await context.test("refuses order cancellation when any succeeded collection exists on the order or its charges", async () => {
    const direct = await seedOrder(db, { shiftId: base.shift.id, totalAmount: 50_000 });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 50_000,
      allocations: [{ orderId: direct.id, amount: 50_000 }],
    });
    const directCancel = await requestJson(
      server,
      "POST",
      orderCancelPath(direct.id),
      cashier.cookie,
      { reason: "Has direct collection" },
    );
    assert.equal(directCancel.status, 409);
    assert.equal(directCancel.body.error.code, "ORDER_HAS_COLLECTIONS");
    assert.equal((await db.order.findUniqueOrThrow({ where: { id: direct.id } })).status, "OPEN");
    assert.equal((await orderUpdatedAudits(direct.id)).length, 0);

    const viaSurcharge = await seedOrder(db, { shiftId: base.shift.id, totalAmount: 20_000 });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: viaSurcharge.id,
      amount: 20_000,
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 20_000,
      allocations: [{ eventSurchargeId: surcharge.id, amount: 20_000 }],
    });
    const surchargeCancel = await requestJson(
      server,
      "POST",
      orderCancelPath(viaSurcharge.id),
      cashier.cookie,
      { reason: "Surcharge collected" },
    );
    assert.equal(surchargeCancel.status, 409);
    assert.equal(surchargeCancel.body.error.code, "ORDER_HAS_COLLECTIONS");
    assert.equal(
      (await db.order.findUniqueOrThrow({ where: { id: viaSurcharge.id } })).status,
      "OPEN",
    );

    const paidWithoutCollection = await seedOrder(db, {
      shiftId: base.shift.id,
      status: "PAID",
      totalAmount: 0,
    });
    const paidCancel = await requestJson(
      server,
      "POST",
      orderCancelPath(paidWithoutCollection.id),
      cashier.cookie,
      { reason: "Already paid state" },
    );
    assert.equal(paidCancel.status, 409);
    assert.equal(paidCancel.body.error.code, "ORDER_NOT_OPEN");
  });

  await context.test("enforces sales.manage and refuses item cancellation on a cancelled order", async () => {
    const order = await seedOrder(db, {
      shiftId: base.shift.id,
      status: "CANCELLED",
      totalAmount: 25_000,
    });
    const line = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 1,
      unitPrice: 25_000,
    });
    const deniedCancel = await requestJson(
      server,
      "POST",
      orderCancelPath(order.id),
      floor.cookie,
      { reason: "No permission" },
    );
    assert.equal(deniedCancel.status, 403);
    assert.equal(deniedCancel.body.error.code, "FORBIDDEN");
    const deniedItem = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      floor.cookie,
      { quantity: 1, reason: "No permission" },
    );
    assert.equal(deniedItem.status, 403);
    assert.equal(deniedItem.body.error.code, "FORBIDDEN");
    const onCancelled = await requestJson(
      server,
      "POST",
      itemCancellationPath(order.id, line.id),
      cashier.cookie,
      { quantity: 1, reason: "Already cancelled" },
    );
    assert.equal(onCancelled.status, 409);
    assert.equal(onCancelled.body.error.code, "ORDER_CANCELLED");
    const stored = await db.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    assert.equal(stored.cancelledQuantity, 0);
  });

  await context.test("serializes concurrent item cancellations so quantities never exceed the remainder", async () => {
    const { order, line } = await seedOrderLine(db, {
      shiftId: base.shift.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 30_000,
    });
    const [first, second] = await Promise.all([
      requestJson(server, "POST", itemCancellationPath(order.id, line.id), cashier.cookie, {
        quantity: 2,
        reason: "Concurrent one",
        requestKey: "concurrent-1",
      }),
      requestJson(server, "POST", itemCancellationPath(order.id, line.id), cashier.cookie, {
        quantity: 2,
        reason: "Concurrent two",
        requestKey: "concurrent-2",
      }),
    ]);
    const statuses = [first.status, second.status].sort((left, right) => left - right);
    assert.deepEqual(statuses, [201, 409]);
    const failed = first.status === 409 ? first : second;
    assert.equal(failed.body.error.code, "ITEM_CANCEL_EXCEEDS_REMAINING");
    const stored = await db.orderItem.findUniqueOrThrow({ where: { id: line.id } });
    assert.equal(stored.cancelledQuantity, 2);
    assert.equal(await db.itemCancellationRequest.count({ where: { orderItemId: line.id } }), 1);
    const storedOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
    assert.equal(storedOrder.totalAmount, 0);
  });

  await context.test("cancelling collected items creates oldest-first refund requests only for attributable excess and replays without duplicates", async () => {
    // Partial collection covered by remaining uncancelled items -> no refund request.
    const coveredOrder = await seedOrder(db, {
      shiftId: base.shift.id,
      totalAmount: 100_000,
    });
    const coveredLine = await seedOrderItem(db, {
      orderId: coveredOrder.id,
      menuItemId: base.menuItem.id,
      quantity: 4,
      unitPrice: 25_000,
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 50_000,
      allocations: [{ orderId: coveredOrder.id, amount: 50_000 }],
    });
    const coveredCancel = await requestJson(
      server,
      "POST",
      itemCancellationPath(coveredOrder.id, coveredLine.id),
      cashier.cookie,
      { quantity: 1, reason: "Still covered", requestKey: "collected-covered-1" },
    );
    assert.equal(coveredCancel.status, 201);
    const coveredResult = itemCancellationOutput.parse(coveredCancel.body);
    assert.deepEqual(coveredResult.refundRequests, []);
    assert.equal(coveredResult.order.itemsAmount, 75_000);

    // Surcharge collection on same order does not trigger item-cancellation refund.
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: coveredOrder.id,
      amount: 30_000,
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 30_000,
      allocations: [{ eventSurchargeId: surcharge.id, amount: 30_000 }],
    });
    const stillCoveredCancel = await requestJson(
      server,
      "POST",
      itemCancellationPath(coveredOrder.id, coveredLine.id),
      cashier.cookie,
      { quantity: 1, reason: "Surcharge ignored", requestKey: "collected-covered-2" },
    );
    assert.equal(stillCoveredCancel.status, 201);
    assert.deepEqual(itemCancellationOutput.parse(stillCoveredCancel.body).refundRequests, []);

    // Next cancel pushes itemsAmount from 50,000 -> 25,000 against 50,000 collected -> 25,000 excess.
    const splitOrder = await seedOrder(db, {
      shiftId: base.shift.id,
      status: "PAID",
      totalAmount: 100_000,
    });
    const splitLine = await seedOrderItem(db, {
      orderId: splitOrder.id,
      menuItemId: base.menuItem.id,
      quantity: 4,
      unitPrice: 25_000,
    });
    const olderTx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 40_000,
      allocations: [{ orderId: splitOrder.id, amount: 40_000 }],
    });
    await db.paymentTransaction.update({
      where: { id: olderTx.id },
      data: { createdAt: addHours(POS_NOON, -2) },
    });
    const newerTx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 60_000,
      allocations: [{ orderId: splitOrder.id, amount: 60_000 }],
    });
    await db.paymentTransaction.update({
      where: { id: newerTx.id },
      data: { createdAt: addHours(POS_NOON, -1) },
    });
    const olderAllocId = olderTx.paymentAllocations[0]!.id;
    const newerAllocId = newerTx.paymentAllocations[0]!.id;

    const splitCancelBody = {
      quantity: 2,
      reason: "Out of beans",
      requestKey: "collected-split-1",
    };
    const splitCancel = await requestJson(
      server,
      "POST",
      itemCancellationPath(splitOrder.id, splitLine.id),
      cashier.cookie,
      splitCancelBody,
    );
    assert.equal(splitCancel.status, 201);
    const splitResult = itemCancellationOutput.parse(splitCancel.body);
    assert.equal(splitResult.order.itemsAmount, 50_000);
    assert.equal(splitResult.refundRequests.length, 2);
    const [firstRefund, secondRefund] = splitResult.refundRequests;
    assert.ok(firstRefund && secondRefund);
    assert.equal(firstRefund.allocationId, olderAllocId);
    assert.equal(firstRefund.amount, 40_000);
    assert.equal(firstRefund.status, "PENDING_APPROVAL");
    assert.equal(firstRefund.requestedById, staff.cashier.id);
    assert.deepEqual(firstRefund.returnedItems, [{ orderItemId: splitLine.id, quantity: 2 }]);
    assert.equal(secondRefund.allocationId, newerAllocId);
    assert.equal(secondRefund.amount, 10_000);
    assert.equal(secondRefund.status, "PENDING_APPROVAL");
    assert.equal(secondRefund.requestedById, staff.cashier.id);
    assert.deepEqual(secondRefund.returnedItems, []);

    // Original collection ledger must remain completely untouched.
    const storedOlder = await db.paymentAllocation.findUniqueOrThrow({ where: { id: olderAllocId } });
    const storedNewer = await db.paymentAllocation.findUniqueOrThrow({ where: { id: newerAllocId } });
    assert.equal(storedOlder.amount, 40_000);
    assert.equal(storedNewer.amount, 60_000);
    assert.equal((await refundAudits("REFUND_REQUESTED", firstRefund.id)).length, 1);
    assert.equal((await refundAudits("REFUND_REQUESTED", secondRefund.id)).length, 1);

    // Replay returns the exact same auto-created refundRequests with no duplicates.
    const replay = await requestJson(
      server,
      "POST",
      itemCancellationPath(splitOrder.id, splitLine.id),
      cashier.cookie,
      splitCancelBody,
    );
    assert.equal(replay.status, 200);
    const replayResult = itemCancellationOutput.parse(replay.body);
    assert.equal(replayResult.replayed, true);
    assert.deepEqual(
      replayResult.refundRequests.map((item) => item.id),
      [firstRefund.id, secondRefund.id],
    );
    assert.equal(
      await db.refundRequest.count({ where: { allocationId: { in: [olderAllocId, newerAllocId] } } }),
      2,
    );

    // Legacy over-collection caps refund at cancelledQty * unitPrice.
    const overOrder = await seedOrder(db, {
      shiftId: base.shift.id,
      status: "PAID",
      totalAmount: 75_000,
    });
    const overLine = await seedOrderItem(db, {
      orderId: overOrder.id,
      menuItemId: base.menuItem.id,
      quantity: 3,
      unitPrice: 25_000,
    });
    await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 100_000,
      allocations: [{ orderId: overOrder.id, amount: 100_000 }],
    });
    const cappedCancel = await requestJson(
      server,
      "POST",
      itemCancellationPath(overOrder.id, overLine.id),
      cashier.cookie,
      { quantity: 1, reason: "Legacy excess cap", requestKey: "collected-cap-1" },
    );
    assert.equal(cappedCancel.status, 201);
    const cappedResult = itemCancellationOutput.parse(cappedCancel.body);
    assert.equal(cappedResult.refundRequests.length, 1);
    assert.equal(cappedResult.refundRequests[0]!.amount, 25_000);
  });

  await context.test("manual refund requests validate source, idempotency, balance, permissions, and evidence views", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id, status: "PAID", totalAmount: 100_000 });
    const line = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 30_000,
    });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: order.id,
      amount: 40_000,
    });
    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: POS_NOON,
      checkedOutAt: addHours(POS_NOON, 1),
      amount: 50_000,
      roomChargeOrderId: order.id,
    });
    const pendingTx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 20_000,
      status: "PENDING",
      allocations: [{ orderId: order.id, amount: 20_000 }],
    });
    const succeededTx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 150_000,
      allocations: [
        { orderId: order.id, amount: 60_000 },
        { eventSurchargeId: surcharge.id, amount: 40_000 },
        { roomRentalId: rental.id, amount: 50_000 },
      ],
    });
    const itemAlloc = succeededTx.paymentAllocations.find((row) => row.orderId === order.id)!;
    const surchargeAlloc = succeededTx.paymentAllocations.find((row) => row.eventSurchargeId === surcharge.id)!;
    const rentalAlloc = succeededTx.paymentAllocations.find((row) => row.roomRentalId === rental.id)!;

    // Pending collection rejected.
    const unconfirmed = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: pendingTx.paymentAllocations[0]!.id,
      amount: 10_000,
      reason: "Pending collection",
    });
    assert.equal(unconfirmed.status, 409);
    assert.equal(unconfirmed.body.error.code, "TRANSACTION_NOT_CONFIRMED");

    // returnedItems rejected on non-ORDER_ITEMS allocation.
    const badSourceItems = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: surchargeAlloc.id,
      amount: 10_000,
      reason: "Invalid returned items",
      returnedItems: [{ orderItemId: line.id, quantity: 1 }],
    });
    assert.equal(badSourceItems.status, 400);
    assert.equal(badSourceItems.body.error.code, "INVALID_INPUT");

    // returnedItems over ordered quantity rejected.
    const badItemQty = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: itemAlloc.id,
      amount: 10_000,
      reason: "Too many returned",
      returnedItems: [{ orderItemId: line.id, quantity: 3 }],
    });
    assert.equal(badItemQty.status, 400);
    assert.equal(badItemQty.body.error.code, "INVALID_INPUT");

    // Create item refund with idempotency key.
    const createBody = {
      allocationId: itemAlloc.id,
      amount: 30_000,
      reason: "  Returned one item  ",
      returnedItems: [{ orderItemId: line.id, quantity: 1 }],
      requestKey: "manual-refund-1",
    };
    const created = await requestJson(server, "POST", refundsPath, requester.cookie, createBody);
    assert.equal(created.status, 201);
    const createdDto = createRefundRequestOutput.parse(created.body);
    assert.equal(createdDto.replayed, false);
    assert.equal(createdDto.status, "PENDING_APPROVAL");
    assert.equal(createdDto.reason, "Returned one item");
    assert.equal(createdDto.targetSource.kind, "ORDER_ITEMS");
    assert.equal(createdDto.targetSource.orderId, order.id);
    assert.equal(createdDto.originalCollection.transactionId, succeededTx.id);
    assert.equal(createdDto.originalCollection.method, "BANK_TRANSFER");
    assert.equal(createdDto.balance.allocationAmount, 60_000);
    assert.equal(createdDto.balance.completedRefundAmount, 0);
    assert.equal(createdDto.balance.reservedRefundAmount, 30_000);
    assert.equal(createdDto.balance.refundableAmount, 30_000);
    assert.equal(createdDto.requestedBy?.id, refundStaff.cashier.id);
    assert.equal((await refundAudits("REFUND_REQUESTED", createdDto.id)).length, 1);

    // Replay returns 200 without double-reserving.
    const replay = await requestJson(server, "POST", refundsPath, requester.cookie, createBody);
    assert.equal(replay.status, 200);
    const replayDto = createRefundRequestOutput.parse(replay.body);
    assert.equal(replayDto.replayed, true);
    assert.equal(replayDto.id, createdDto.id);
    assert.equal(replayDto.balance.reservedRefundAmount, 30_000);

    // Mismatched key payload -> 409 REFUND_REQUEST_CONFLICT.
    const mismatch = await requestJson(server, "POST", refundsPath, requester.cookie, {
      ...createBody,
      amount: 20_000,
    });
    assert.equal(mismatch.status, 409);
    assert.equal(mismatch.body.error.code, "REFUND_REQUEST_CONFLICT");

    // Reserved auto-refund prefix is rejected on manual refund creation.
    const reservedPrefix = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: itemAlloc.id,
      amount: 1_000,
      reason: "Attempt reserved prefix",
      requestKey: "item-cancel:99:1",
    });
    assert.equal(reservedPrefix.status, 400);
    assert.equal(reservedPrefix.body.error.code, "INVALID_INPUT");

    // Over-limit refused.
    const overLimit = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: itemAlloc.id,
      amount: 30_001,
      reason: "Too much",
    });
    assert.equal(overLimit.status, 409);
    assert.equal(overLimit.body.error.code, "REFUND_EXCEEDS_BALANCE");

    // Surcharge and room-rental requests succeed and appear with their source kind.
    const surchargeRefund = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: surchargeAlloc.id,
      amount: 15_000,
      reason: "Event adjustment",
    });
    assert.equal(surchargeRefund.status, 201);
    assert.equal(createRefundRequestOutput.parse(surchargeRefund.body).targetSource.kind, "EVENT_SURCHARGE");

    const rentalRefund = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: rentalAlloc.id,
      amount: 20_000,
      reason: "Room AC outage",
    });
    assert.equal(rentalRefund.status, 201);
    assert.equal(createRefundRequestOutput.parse(rentalRefund.body).targetSource.kind, "ROOM_RENTAL");

    // GET detail and filtered paginated list work for requester and approver.
    const detail = await requestJson(server, "GET", refundDetailPath(createdDto.id), approver.cookie);
    assert.equal(detail.status, 200);
    const detailDto = refundRequestDto.parse(detail.body);
    assert.equal(detailDto.id, createdDto.id);
    assert.equal(detailDto.balance.refundableAmount, 30_000);

    const list = await requestJson(
      server,
      "GET",
      `${refundsPath}?orderId=${order.id}&sourceKind=ROOM_RENTAL&page=1&pageSize=10`,
      approver.cookie,
    );
    assert.equal(list.status, 200);
    const listDto = refundRequestListOutput.parse(list.body);
    assert.equal(listDto.pagination.totalItems, 1);
    assert.equal(listDto.items[0]!.targetSource.roomRentalId, rental.id);

    const pastEnd = await requestJson(
      server,
      "GET",
      `${refundsPath}?orderId=${order.id}&page=9&pageSize=10`,
      requester.cookie,
    );
    assert.equal(pastEnd.status, 200);
    const pastEndDto = refundRequestListOutput.parse(pastEnd.body);
    assert.deepEqual(pastEndDto.items, []);
    assert.equal(pastEndDto.pagination.totalItems, 3);

    // Server-side permission enforcement: requester cannot approve or reject.
    const deniedApprove = await requestJson(
      server,
      "POST",
      refundApprovePath(createdDto.id),
      requester.cookie,
      { approvalBasis: "Unauthorized approval" },
    );
    assert.equal(deniedApprove.status, 403);
    assert.equal(deniedApprove.body.error.code, "FORBIDDEN");
    const deniedReject = await requestJson(
      server,
      "POST",
      refundRejectPath(createdDto.id),
      requester.cookie,
      { approvalBasis: "Unauthorized rejection" },
    );
    assert.equal(deniedReject.status, 403);
    assert.equal(deniedReject.body.error.code, "FORBIDDEN");
  });

  await context.test("approve and reject enforce finality and rejection frees holds for PENDING_APPROVAL and FAILED", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id, status: "PAID", totalAmount: 100_000 });
    const tx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 100_000,
      allocations: [{ orderId: order.id, amount: 100_000 }],
    });
    const allocId = tx.paymentAllocations[0]!.id;

    // Approve path + finality checks.
    const req1 = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 40_000,
        reason: "Approve me",
      })).body,
    );
    const approvedRes = await requestJson(server, "POST", refundApprovePath(req1.id), approver.cookie, {
      approvalBasis: "  Confirmed with manager  ",
    });
    assert.equal(approvedRes.status, 200);
    const approved = refundRequestDto.parse(approvedRes.body);
    assert.equal(approved.status, "APPROVED");
    assert.equal(approved.reviewer?.id, refundStaff.manager.id);
    assert.equal(approved.approvalBasis, "Confirmed with manager");
    assert.ok(approved.approvedAt !== null);
    assert.equal(approved.balance.reservedRefundAmount, 40_000);
    assert.equal(approved.balance.refundableAmount, 60_000);
    assert.equal((await refundAudits("REFUND_APPROVED", req1.id)).length, 1);

    const repeatApprove = await requestJson(server, "POST", refundApprovePath(req1.id), approver.cookie, {
      approvalBasis: "Second click",
    });
    assert.equal(repeatApprove.status, 409);
    assert.equal(repeatApprove.body.error.code, "REFUND_DECISION_FINAL");

    const rejectApproved = await requestJson(server, "POST", refundRejectPath(req1.id), approver.cookie, {
      approvalBasis: "Changed mind",
    });
    assert.equal(rejectApproved.status, 409);
    assert.equal(rejectApproved.body.error.code, "REFUND_DECISION_FINAL");

    // Reject PENDING_APPROVAL frees hold immediately.
    const req2 = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 60_000,
        reason: "Reject pending",
      })).body,
    );
    assert.equal(req2.balance.refundableAmount, 0);
    const rejectedPendingRes = await requestJson(server, "POST", refundRejectPath(req2.id), approver.cookie, {
      approvalBasis: "Duplicate claim",
    });
    assert.equal(rejectedPendingRes.status, 200);
    const rejectedPending = refundRequestDto.parse(rejectedPendingRes.body);
    assert.equal(rejectedPending.status, "REJECTED");
    assert.equal(rejectedPending.balance.reservedRefundAmount, 40_000);
    assert.equal(rejectedPending.balance.refundableAmount, 60_000);
    assert.equal((await refundAudits("REFUND_REJECTED", req2.id)).length, 1);

    const approveRejected = await requestJson(server, "POST", refundApprovePath(req2.id), approver.cookie, {
      approvalBasis: "Cannot revive",
    });
    assert.equal(approveRejected.status, 409);
    assert.equal(approveRejected.body.error.code, "REFUND_DECISION_FINAL");

    // Reject FAILED frees hold; approve FAILED is refused.
    const req3 = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 60_000,
        reason: "Bank payout rejected",
      })).body,
    );
    await db.refundRequest.update({
      where: { id: req3.id },
      data: { status: "FAILED" },
    });
    const approveFailed = await requestJson(server, "POST", refundApprovePath(req3.id), approver.cookie, {
      approvalBasis: "Try approve failed",
    });
    assert.equal(approveFailed.status, 409);
    assert.equal(approveFailed.body.error.code, "REFUND_DECISION_FINAL");

    const rejectFailedRes = await requestJson(server, "POST", refundRejectPath(req3.id), approver.cookie, {
      approvalBasis: "Release hold after definitive failure",
    });
    assert.equal(rejectFailedRes.status, 200);
    const rejectFailed = refundRequestDto.parse(rejectFailedRes.body);
    assert.equal(rejectFailed.status, "REJECTED");
    assert.equal(rejectFailed.balance.reservedRefundAmount, 40_000);
    assert.equal(rejectFailed.balance.refundableAmount, 60_000);
    assert.equal((await refundAudits("REFUND_REJECTED", req3.id)).length, 1);

    // COMPLETED is immutable against both approve and reject.
    const req4 = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 60_000,
        reason: "Completed refund",
      })).body,
    );
    await db.refundRequest.update({
      where: { id: req4.id },
      data: { status: "COMPLETED" },
    });
    await Promise.all(
      [refundApprovePath(req4.id), refundRejectPath(req4.id)].map(async (path) => {
        const immutable = await requestJson(server, "POST", path, approver.cookie, {
          approvalBasis: "Too late",
        });
        assert.equal(immutable.status, 409);
        assert.equal(immutable.body.error.code, "REFUND_DECISION_FINAL");
      }),
    );
  });

  await context.test("serializes concurrent refund requests so they cannot exceed the allocation's refundable balance", async () => {
    const order = await seedOrder(db, { shiftId: base.shift.id, status: "PAID", totalAmount: 100_000 });
    const tx = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 100_000,
      allocations: [{ orderId: order.id, amount: 100_000 }],
    });
    const allocId = tx.paymentAllocations[0]!.id;

    const [first, second] = await Promise.all([
      requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 60_000,
        reason: "Concurrent refund A",
        requestKey: "concurrent-refund-a",
      }),
      requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 60_000,
        reason: "Concurrent refund B",
        requestKey: "concurrent-refund-b",
      }),
    ]);
    const statuses = [first.status, second.status].toSorted((left, right) => left - right);
    assert.deepEqual(statuses, [201, 409]);
    const rejected = first.status === 409 ? first : second;
    assert.equal(rejected.body.error.code, "REFUND_EXCEEDS_BALANCE");
    const persisted = await db.refundRequest.findMany({
      where: { allocationId: allocId },
      orderBy: { id: "asc" },
    });
    assert.equal(persisted.length, 1);
    assert.equal(persisted[0]!.amount, 60_000);
    assert.equal(persisted[0]!.status, "PENDING_APPROVAL");
  });

  await context.test("executes cash refunds atomically, updates expectedCash, replays idempotently, and blocks unapproved or closed-shift execution", async () => {

    const shiftBeforeRes = await requestJson(server, "GET", "/api/v1/shifts/current", requester.cookie);
    assert.equal(shiftBeforeRes.status, 200);
    const shiftBefore = currentShiftOutput.parse(shiftBeforeRes.body);

    const order = await seedOrder(db, { shiftId: base.shift.id, status: "PAID", totalAmount: 80_000 });
    const item = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 40_000,
    });
    const cashCollection = await seedCashCollection(db, {
      shiftId: base.shift.id,
      orderId: order.id,
      amount: 80_000,
      cashTendered: 100_000,
      allocations: [{ orderId: order.id, amount: 80_000 }],
    });
    const allocId = cashCollection.paymentAllocations[0]!.id;

    const createdRes = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId: allocId,
      amount: 40_000,
      reason: "Cash guest returned one drink",
      returnedItems: [{ orderItemId: item.id, quantity: 1 }],
    });
    assert.equal(createdRes.status, 201);
    const refund = createRefundRequestOutput.parse(createdRes.body);

    // Unapproved execution is refused.
    const unapprovedExec = await requestJson(server, "POST", refundExecutePath(refund.id), requester.cookie, {});
    assert.equal(unapprovedExec.status, 409);
    assert.equal(unapprovedExec.body.error.code, "REFUND_NOT_APPROVED");

    const approvedRes = await requestJson(server, "POST", refundApprovePath(refund.id), approver.cookie, {
      approvalBasis: "Verified cash refund",
    });
    assert.equal(approvedRes.status, 200);

    // Execution without an open shift is refused.
    await withClosedShift(db, base.shift.id, async () => {
      const closedExec = await requestJson(server, "POST", refundExecutePath(refund.id), requester.cookie, {});
      assert.equal(closedExec.status, 409);
      assert.equal(closedExec.body.error.code, "SHIFT_NOT_OPEN");
    });

    // Concurrent execute calls create at most one PaymentTransaction and payout.
    const execBody = { requestKey: "cash-exec-key-1" };
    const [execA, execB] = await Promise.all([
      requestJson(server, "POST", refundExecutePath(refund.id), requester.cookie, execBody),
      requestJson(server, "POST", refundExecutePath(refund.id), requester.cookie, execBody),
    ]);
    const execStatuses = [execA.status, execB.status].toSorted((left, right) => left - right);
    assert.deepEqual(execStatuses, [200, 201]);
    const firstExec = refundExecutionOutput.parse(execA.status === 201 ? execA.body : execB.body);
    const replayExec = refundExecutionOutput.parse(execA.status === 200 ? execA.body : execB.body);

    assert.equal(firstExec.replayed, false);
    assert.equal(replayExec.replayed, true);
    assert.equal(firstExec.status, "COMPLETED");
    assert.equal(replayExec.status, "COMPLETED");
    assert.equal(firstExec.refundTransaction.id, replayExec.refundTransaction.id);
    assert.equal(firstExec.refundTransaction.kind, "REFUND");
    assert.equal(firstExec.refundTransaction.method, "CASH");
    assert.equal(firstExec.refundTransaction.status, "SUCCEEDED");
    assert.equal(firstExec.refundTransaction.cashTendered, null);
    assert.equal(firstExec.refundTransaction.receivedInShiftId, base.shift.id);
    assert.equal(firstExec.refundTransactionId, firstExec.refundTransaction.id);

    // Replay after the shift closes succeeds for the matching requestKey and rejects mismatches.
    await withClosedShift(db, base.shift.id, async () => {
      const postCloseReplay = await requestJson(
        server,
        "POST",
        refundExecutePath(refund.id),
        requester.cookie,
        execBody,
      );
      assert.equal(postCloseReplay.status, 200);
      const postCloseDto = refundExecutionOutput.parse(postCloseReplay.body);
      assert.equal(postCloseDto.replayed, true);
      assert.equal(postCloseDto.refundTransaction.id, firstExec.refundTransaction.id);

      const wrongKey = await requestJson(
        server,
        "POST",
        refundExecutePath(refund.id),
        requester.cookie,
        { requestKey: "cash-exec-key-other" },
      );
      assert.equal(wrongKey.status, 409);
      assert.equal(wrongKey.body.error.code, "DUPLICATE_IDENTIFIER");

      const wrongPayload = await requestJson(
        server,
        "POST",
        refundExecutePath(refund.id),
        requester.cookie,
        { requestKey: "cash-exec-key-1", transferContent: "Different note" },
      );
      assert.equal(wrongPayload.status, 409);
      assert.equal(wrongPayload.body.error.code, "DUPLICATE_IDENTIFIER");
    });

    const shiftAfterRes = await requestJson(server, "GET", "/api/v1/shifts/current", requester.cookie);
    assert.equal(shiftAfterRes.status, 200);
    const shiftAfter = currentShiftOutput.parse(shiftAfterRes.body);
    assert.equal(shiftAfter.expectedCash, shiftBefore.expectedCash + 80_000 - 40_000);
    assert.equal(shiftAfter.cash.cashRefunds.count, shiftBefore.cash.cashRefunds.count + 1);
    assert.equal(shiftAfter.cash.cashRefunds.total, shiftBefore.cash.cashRefunds.total + 40_000);

    // Reconcile rejects cash refunds.
    const reconcileCash = await requestJson(server, "POST", refundReconcilePath(refund.id), approver.cookie, {
      outcome: "SUCCEEDED",
      bankReference: "CASH-NOT-BANK-1",
    });
    assert.equal(reconcileCash.status, 409);
    assert.equal(reconcileCash.body.error.code, "PAYMENT_NOT_RECONCILABLE");

    // Verify REFUND_COMPLETED audit evidence satisfies collection-refund and profit report contracts.
    const completedAudits = await refundAudits("REFUND_COMPLETED", refund.id);
    assert.equal(completedAudits.length, 1);
    const completedAudit = completedAudits[0]!;
    const persistedTx = await db.paymentTransaction.findUniqueOrThrow({
      where: { id: firstExec.refundTransaction.id },
    });
    const persistedReq = await db.refundRequest.findUniqueOrThrow({
      where: { id: refund.id },
    });
    assert.ok(completedAudit.createdAt >= persistedTx.createdAt);
    assert.ok(completedAudit.createdAt >= persistedReq.createdAt);
    assert.deepEqual(auditDetails(completedAudit), {
      transactionId: firstExec.refundTransaction.id,
      amount: 40_000,
      returnedItems: [{ orderItemId: item.id, quantity: 1 }],
      revenueImpact: {
        kind: "DEDUCTION",
        key: `refund-request-${refund.id}`,
      },
    });
    const orderSummaryRes = await requestJson(server, "GET", `/api/v1/orders/${order.id}`, requester.cookie);
    assert.equal(orderSummaryRes.status, 200);
    assert.equal(orderSummaryRes.body.dueAmount, 0);
  });

  await context.test("handles bank-transfer pending holds, shift handover, unique bankReference reconciliation, failed holds, and reporting parity", async () => {
    const shiftOpenRes = await requestJson(server, "GET", "/api/v1/shifts/current", requester.cookie);
    assert.equal(shiftOpenRes.status, 200);
    const initialShift = currentShiftOutput.parse(shiftOpenRes.body);

    const order = await seedOrder(db, { shiftId: base.shift.id, status: "PAID", totalAmount: 100_000 });
    const item = await seedOrderItem(db, {
      orderId: order.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 50_000,
    });
    const bankCollection = await seedCollection(db, {
      shiftId: base.shift.id,
      amount: 100_000,
      allocations: [{ orderId: order.id, amount: 100_000 }],
    });
    await db.auditLog.create({
      data: {
        action: "PAYMENT_CONFIRMED",
        entityType: "PaymentTransaction",
        entityKey: { id: bankCollection.id },
        employeeId: base.employee.id,
        createdAt: bankCollection.createdAt,
        details: {
          transactionId: bankCollection.id,
          amount: 100_000,
          fullyPaidOrderIds: [order.id],
          paidItems: [{ orderItemId: item.id, quantity: 2 }],
        },
      },
    });
    const allocId = bankCollection.paymentAllocations[0]!.id;

    // 1. Create and approve first bank-transfer refund (will succeed after handover).
    const todayVietnam = new Date(Date.now() + 7 * 3_600_000).toISOString().slice(0, 10);
    const range = vietnamDateRange(todayVietnam, todayVietnam);
    const baselineDeductions = await collectRevenueDeductions(
      db,
      { fromDate: todayVietnam, toDate: todayVietnam },
      range,
    );
    const firstReq = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 50_000,
        reason: "Returned first item paid by transfer",
        returnedItems: [{ orderItemId: item.id, quantity: 1 }],
      })).body,
    );
    await requestJson(server, "POST", refundApprovePath(firstReq.id), approver.cookie, {
      approvalBasis: "Verified bank transfer receipt",
    });

    const execBankRes = await requestJson(server, "POST", refundExecutePath(firstReq.id), requester.cookie, {
      transferContent: "Refund order #1",
    });
    assert.equal(execBankRes.status, 201);
    const execBank = refundExecutionOutput.parse(execBankRes.body);
    assert.equal(execBank.status, "APPROVED");
    assert.equal(execBank.refundTransaction.method, "BANK_TRANSFER");
    assert.equal(execBank.refundTransaction.status, "PENDING");
    assert.equal(execBank.refundTransaction.cashTendered, null);
    assert.equal(execBank.balance.reservedRefundAmount, 50_000);
    assert.equal(execBank.balance.refundableAmount, 50_000);
    assert.equal((await refundAudits("REFUND_COMPLETED", firstReq.id)).length, 0);

    // Repeated execute replays idempotently without creating a second transaction.
    const execBankReplayRes = await requestJson(server, "POST", refundExecutePath(firstReq.id), requester.cookie, {});
    assert.equal(execBankReplayRes.status, 200);
    const execBankReplay = refundExecutionOutput.parse(execBankReplayRes.body);
    assert.equal(execBankReplay.replayed, true);
    assert.equal(execBankReplay.refundTransaction.id, execBank.refundTransaction.id);

    // Pending bank-transfer refund does not change expectedCash and appears in shift pending handover.
    const shiftWithPending = currentShiftOutput.parse(
      (await requestJson(server, "GET", "/api/v1/shifts/current", requester.cookie)).body,
    );
    assert.equal(shiftWithPending.expectedCash, initialShift.expectedCash);
    const pendingEntry = shiftWithPending.pendingHandover.pendingQrTransactions.find(
      (row) => row.id === execBank.refundTransaction.id,
    );
    assert.ok(pendingEntry);
    assert.equal(pendingEntry.kind, "REFUND");
    assert.equal(pendingEntry.method, "BANK_TRANSFER");
    assert.equal(pendingEntry.status, "PENDING");
    assert.equal(pendingEntry.amount, 50_000);

    // Pending bank-transfer refund is outside completed profit-report deductions.
    const nowIso = new Date().toISOString();
    const pendingDeductions = await collectRevenueDeductions(
      db,
      { fromDate: todayVietnam, toDate: todayVietnam },
      range,
    );
    assert.ok(
      pendingDeductions.entries.every(
        (entry) => entry.sourceId !== `refund:${firstReq.id}`,
      ),
    );
    assert.deepEqual(pendingDeductions.issues, baselineDeductions.issues);

    // Duplicate bankReference is rejected and leaves pending state intact.
    const otherTx = await db.paymentTransaction.create({
      data: {
        receivedInShiftId: base.shift.id,
        kind: "COLLECTION",
        method: "BANK_TRANSFER",
        amount: 10_000,
        status: "SUCCEEDED",
        bankReference: "FT-DUP-REF-999",
      },
    });
    try {
      assert.ok(otherTx.id > 0);
      const dupRefRes = await requestJson(server, "POST", refundReconcilePath(firstReq.id), approver.cookie, {
        outcome: "SUCCEEDED",
        bankReference: "FT-DUP-REF-999",
      });
      assert.equal(dupRefRes.status, 409);
      assert.equal(dupRefRes.body.error.code, "DUPLICATE_IDENTIFIER");
    } finally {
      await db.paymentTransaction.delete({ where: { id: otherTx.id } });
    }

    // Close Shift 1 and verify the pending bank-transfer refund survives in handover snapshot.
    const closeRes = await requestJson(server, "POST", `/api/v1/shifts/${base.shift.id}/close`, requester.cookie, {
      revision: shiftWithPending.revision,
      countedCash: shiftWithPending.expectedCash,
    });
    assert.equal(closeRes.status, 200);
    const closedShift = shiftCloseOutput.parse(closeRes.body);
    assert.ok(
      closedShift.handover.pendingQrTransactions.some(
        (row) => row.id === execBank.refundTransaction.id && row.kind === "REFUND",
      ),
    );

    const reconcileBody = {
      outcome: "SUCCEEDED",
      bankReference: "FT-UNIQUE-REF-001",
      reconciliationNote: "Bank confirmed payout",
    };
    const reconcilePath = refundReconcilePath(firstReq.id);
    const blocked = await requestJson(server, "POST", reconcilePath, approver.cookie, reconcileBody);
    assert.equal(blocked.status, 409);
    assert.equal(blocked.body.error.code, "SHIFT_NOT_OPEN");
    const pendingRefund = await requestJson(server, "GET", refundDetailPath(firstReq.id), approver.cookie);
    assert.equal(pendingRefund.status, 200);
    const pendingDetail = refundRequestDto.parse(pendingRefund.body);
    assert.equal(pendingDetail.status, "APPROVED");
    assert.equal(pendingDetail.balance.reservedRefundAmount, firstReq.amount);
    const pendingTransaction = await db.paymentTransaction.findUniqueOrThrow({
      where: { id: execBank.refundTransaction.id },
    });
    assert.equal(pendingTransaction.status, "PENDING");
    assert.equal(pendingTransaction.bankReference, null);
    assert.equal((await refundAudits("REFUND_COMPLETED", firstReq.id)).length, 0);

    const preview = handoverPreviewOutput.parse(
      (await requestJson(server, "GET", "/api/v1/shifts/handover-preview", requester.cookie)).body,
    );
    const openShift2Res = await requestJson(server, "POST", "/api/v1/shifts/open", requester.cookie, {
      revision: preview.revision,
      openingCashAdjustment: 0,
    });
    assert.equal(openShift2Res.status, 201);

    // Reconcile SUCCEEDED with unique bankReference completes the request and emits REFUND_COMPLETED.
    const reconcileOkRes = await requestJson(server, "POST", reconcilePath, approver.cookie, reconcileBody);
    assert.equal(reconcileOkRes.status, 200);
    const reconcileOk = refundExecutionOutput.parse(reconcileOkRes.body);
    assert.equal(reconcileOk.replayed, false);
    assert.equal(reconcileOk.status, "COMPLETED");
    assert.equal(reconcileOk.refundTransaction.status, "SUCCEEDED");
    assert.equal(reconcileOk.refundTransaction.bankReference, "FT-UNIQUE-REF-001");
    assert.equal(reconcileOk.refundTransaction.receivedInShiftId, base.shift.id);
    assert.equal((await refundAudits("REFUND_COMPLETED", firstReq.id)).length, 1);

    // Pending handover no longer lists the reconciled refund transaction.
    const shift2Current = currentShiftOutput.parse(
      (await requestJson(server, "GET", "/api/v1/shifts/current", requester.cookie)).body,
    );
    assert.ok(
      shift2Current.pendingHandover.pendingQrTransactions.every(
        (row) => row.id !== execBank.refundTransaction.id,
      ),
    );
    await withClosedShift(db, shift2Current.shift.id, async () => {
      const replay = await requestJson(server, "POST", reconcilePath, approver.cookie, reconcileBody);
      assert.equal(replay.status, 200);
      const replayed = refundExecutionOutput.parse(replay.body);
      assert.equal(replayed.replayed, true);
      assert.equal(replayed.refundTransaction.id, execBank.refundTransaction.id);
    });
    assert.equal((await refundAudits("REFUND_COMPLETED", firstReq.id)).length, 1);

    // Verify completed refund is included in profit-reports deductions without adding new issues.
    const afterDeductions = await collectRevenueDeductions(
      db,
      { fromDate: todayVietnam, toDate: todayVietnam },
      range,
    );
    assert.deepEqual(afterDeductions.issues, baselineDeductions.issues);
    const matchedDeduction = afterDeductions.entries.find(
      (entry) => entry.sourceId === `refund:${firstReq.id}`,
    );
    assert.ok(matchedDeduction);
    assert.equal(matchedDeduction.amount, 50_000);

    // Verify collection-refunds report includes our completed refund cleanly with COMPLETE status.
    const fromIso = new Date(Date.now() - 2 * 3_600_000).toISOString();
    const toIso = new Date(Date.parse(nowIso) + 2 * 3_600_000).toISOString();
    const reportRes = await requestJson(
      server,
      "GET",
      `/api/v1/collection-refund-reports?from=${encodeURIComponent(fromIso)}&to=${encodeURIComponent(toIso)}&orderId=${order.id}`,
      approver.cookie,
    );
    assert.equal(reportRes.status, 200);
    const report = collectionReportOutput.parse(reportRes.body);
    assert.equal(report.dataStatus, "COMPLETE");
    assert.deepEqual(report.issues, []);
    assert.ok(report.items.some((row) => row.kind === "REFUND" && row.id === firstReq.id && row.amount === "50000"));
    assert.equal(report.summary.collected, "100000");
    assert.equal(report.summary.refunded, "50000");
    assert.equal(report.summary.net, "50000");
    assert.equal(report.bestSellingItems.status, "COMPLETE");
    assert.equal(report.bestSellingItems.items[0]?.quantity, 1);

    // 2. Second bank-transfer refund: reconcile FAILED keeps hold until approver rejects.
    const secondReq = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: allocId,
        amount: 50_000,
        reason: "Second item transfer refund",
      })).body,
    );
    await requestJson(server, "POST", refundApprovePath(secondReq.id), approver.cookie, {
      approvalBasis: "Approved second transfer",
    });
    const execSecondRes = await requestJson(server, "POST", refundExecutePath(secondReq.id), requester.cookie, {});
    assert.equal(execSecondRes.status, 201);

    const failRes = await requestJson(server, "POST", refundReconcilePath(secondReq.id), approver.cookie, {
      outcome: "FAILED",
      reason: "Beneficiary account closed",
    });
    assert.equal(failRes.status, 200);
    const failBody = refundExecutionOutput.parse(failRes.body);
    assert.equal(failBody.replayed, false);
    assert.equal(failBody.status, "FAILED");
    assert.equal(failBody.refundTransaction.status, "RETURNED");
    assert.equal(failBody.refundTransaction.reconciliationNote, "Beneficiary account closed");
    assert.equal(failBody.balance.reservedRefundAmount, 50_000);
    assert.equal(failBody.balance.refundableAmount, 0);
    assert.equal((await refundAudits("REFUND_COMPLETED", secondReq.id)).length, 0);
    const failedAudits = await refundAudits("RECORD_UPDATED", secondReq.id);
    assert.equal(failedAudits.length, 1);
    const failedAudit = failedAudits[0]!;
    assert.equal(failedAudit.employeeId, refundStaff.manager.id);
    assert.deepEqual(auditDetails(failedAudit), {
      refundRequestId: secondReq.id,
      transactionId: failBody.refundTransaction.id,
      reason: "Beneficiary account closed",
      before: { status: "APPROVED" },
      after: { status: "FAILED" },
    });

    // Repeated reconcile FAILED replays idempotently; execute or SUCCEEDED is refused.
    const failReplayRes = await requestJson(server, "POST", refundReconcilePath(secondReq.id), approver.cookie, {
      outcome: "FAILED",
      reason: "Beneficiary account closed",
    });
    assert.equal(failReplayRes.status, 200);
    assert.equal(refundExecutionOutput.parse(failReplayRes.body).replayed, true);
    assert.equal((await refundAudits("RECORD_UPDATED", secondReq.id)).length, 1);

    const execAfterFail = await requestJson(server, "POST", refundExecutePath(secondReq.id), requester.cookie, {});
    assert.equal(execAfterFail.status, 409);
    assert.equal(execAfterFail.body.error.code, "REFUND_NOT_APPROVED");

    const okAfterFail = await requestJson(server, "POST", refundReconcilePath(secondReq.id), approver.cookie, {
      outcome: "SUCCEEDED",
      bankReference: "FT-CANNOT-REVIVE",
    });
    assert.equal(okAfterFail.status, 409);
    assert.equal(okAfterFail.body.error.code, "PAYMENT_NOT_RECONCILABLE");

    // Only approver rejection releases the hold.
    const rejectFailedRes = await requestJson(server, "POST", refundRejectPath(secondReq.id), approver.cookie, {
      approvalBasis: "Confirmed failed transfer; release hold",
    });
    assert.equal(rejectFailedRes.status, 200);
    const rejectedFailed = refundRequestDto.parse(rejectFailedRes.body);
    assert.equal(rejectedFailed.status, "REJECTED");
    assert.equal(rejectedFailed.balance.reservedRefundAmount, 0);
    assert.equal(rejectedFailed.balance.refundableAmount, 50_000);

    // Reconcile FAILED after rejection reports REFUND_DECISION_FINAL.
    const failAfterReject = await requestJson(server, "POST", refundReconcilePath(secondReq.id), approver.cookie, {
      outcome: "FAILED",
      reason: "Already rejected",
    });
    assert.equal(failAfterReject.status, 409);
    assert.equal(failAfterReject.body.error.code, "REFUND_DECISION_FINAL");

    // Restore clean open shift id reference isn't needed because this is the last suite section;
    // keep surcharge & rental independence test using the currently open shift.
    const currentShift2 = currentShiftOutput.parse(
      (await requestJson(server, "GET", "/api/v1/shifts/current", requester.cookie)).body,
    );
    const surchargeOrder = await seedOrder(db, {
      shiftId: currentShift2.shift.id,
      status: "PAID",
      totalAmount: 30_000,
    });
    const surcharge = await seedEventSurcharge(db, {
      areaId: base.area.id,
      orderId: surchargeOrder.id,
      amount: 30_000,
    });
    const checkInBefore = await db.eventCheckIn.findUniqueOrThrow({
      where: { id: surcharge.checkInId },
      include: { attendance: true },
    });
    const surchargeCashTx = await seedCashCollection(db, {
      shiftId: currentShift2.shift.id,
      orderId: surchargeOrder.id,
      amount: 30_000,
      allocations: [{ eventSurchargeId: surcharge.id, amount: 30_000 }],
    });
    const surchargeReq = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: surchargeCashTx.paymentAllocations[0]!.id,
        amount: 30_000,
        reason: "Event surcharge goodwill refund",
      })).body,
    );
    await requestJson(server, "POST", refundApprovePath(surchargeReq.id), approver.cookie, {
      approvalBasis: "Approved surcharge refund",
    });
    const execSurchargeRes = await requestJson(server, "POST", refundExecutePath(surchargeReq.id), requester.cookie, {});
    assert.equal(execSurchargeRes.status, 201);
    const checkInAfter = await db.eventCheckIn.findUnique({
      where: { id: checkInBefore.id },
      include: { attendance: true },
    });
    assert.ok(checkInAfter !== null);
    assert.equal(checkInAfter.guestCount, checkInBefore.guestCount);
    assert.equal(checkInAfter.attendance.id, checkInBefore.attendance.id);
    const surchargeOrderAfter = await requestJson(server, "GET", `/api/v1/orders/${surchargeOrder.id}`, requester.cookie);
    assert.equal(surchargeOrderAfter.body.dueAmount, 0);

    // Room-rental refund leaves rental record intact and never re-opens dueAmount.
    const rental = await seedRental(db, {
      roomId: base.room.id,
      checkedInAt: addHours(POS_NOON, -1),
      checkedOutAt: POS_NOON,
      amount: 60_000,
    });
    const rentalOrder = await seedOrder(db, {
      shiftId: currentShift2.shift.id,
      roomRentalId: rental.id,
      status: "PAID",
      totalAmount: 60_000,
    });
    await linkRentalToOrder(db, rental.id, rentalOrder.id);
    const rentalCashTx = await seedCashCollection(db, {
      shiftId: currentShift2.shift.id,
      orderId: rentalOrder.id,
      amount: 60_000,
      allocations: [{ roomRentalId: rental.id, amount: 60_000 }],
    });
    const rentalReq = createRefundRequestOutput.parse(
      (await requestJson(server, "POST", refundsPath, requester.cookie, {
        allocationId: rentalCashTx.paymentAllocations[0]!.id,
        amount: 60_000,
        reason: "Room rental AC outage refund",
      })).body,
    );
    await requestJson(server, "POST", refundApprovePath(rentalReq.id), approver.cookie, {
      approvalBasis: "Approved room refund",
    });
    const execRentalRes = await requestJson(server, "POST", refundExecutePath(rentalReq.id), requester.cookie, {});
    assert.equal(execRentalRes.status, 201);
    const rentalAfter = await db.roomRental.findUnique({ where: { id: rental.id } });
    assert.ok(rentalAfter !== null);
    assert.deepEqual(rentalAfter.checkedOutAt, POS_NOON);
    const rentalOrderAfter = await requestJson(server, "GET", `/api/v1/orders/${rentalOrder.id}`, requester.cookie);
    assert.equal(rentalOrderAfter.body.dueAmount, 0);
  });

  await context.test("replays concurrent identical item cancellation and manual refund retries after waiting on the row lock", async () => {
    const cashier2 = await login(server, "orders-cashier-2", ORDERS_STAFF_PASSWORD);
    const currentShift = currentShiftOutput.parse(
      (await requestJson(server, "GET", "/api/v1/shifts/current", requester.cookie)).body,
    );
    const { order, line } = await seedOrderLine(db, {
      shiftId: currentShift.shift.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 30_000,
    });
    const collection = await seedCollection(db, {
      shiftId: currentShift.shift.id,
      amount: 60_000,
      allocations: [{ orderId: order.id, amount: 60_000 }],
    });

    // Distinct accounts avoid serializing on the auth employee lock before the target row lock.
    const cancelInput = {
      quantity: 2,
      reason: "Concurrent identical cancel",
      requestKey: "concurrent-identical-cancel",
    };
    // Probe the first lock (payment_transactions) so neither worker blocks the other before the gate.
    const [cancelA, cancelB] = await runSynchronizedRetryPair(
      "payment_transactions",
      collection.id,
      "concurrent item cancellations",
      [
        () => cancelOrderItem(cashier.token, order.id, line.id, cancelInput),
        () => cancelOrderItem(cashier2.token, order.id, line.id, cancelInput),
      ],
    );
    assert.equal(cancelA.cancellation.id, cancelB.cancellation.id);

    // Fresh collection so step 1's auto-created refund request has not consumed this allocation's balance.
    const manualOrder = await seedOrder(db, {
      shiftId: currentShift.shift.id,
      status: "PAID",
      totalAmount: 60_000,
    });
    const manualCollection = await seedCollection(db, {
      shiftId: currentShift.shift.id,
      amount: 60_000,
      allocations: [{ orderId: manualOrder.id, amount: 60_000 }],
    });
    const refundInput = {
      allocationId: manualCollection.paymentAllocations[0]!.id,
      amount: 60_000,
      reason: "Concurrent identical manual refund",
      requestKey: "concurrent-identical-refund",
    };
    const [refundA, refundB] = await runSynchronizedRetryPair(
      "payment_transactions",
      manualCollection.id,
      "concurrent manual refund requests",
      [
        () => createManualRefundRequest(requester.token, refundInput),
        () => createManualRefundRequest(cashier.token, refundInput),
      ],
    );
    assert.equal(refundA.id, refundB.id);
  });

  await context.test("cumulative returned quantities cannot exceed the settled sale after cancellation", async () => {
    const { order, line } = await seedOrderLine(db, {
      shiftId: base.shift.id,
      menuItemId: base.menuItem.id,
      quantity: 2,
      unitPrice: 30_000,
    });
    const collected = await requestJson(
      server, "POST", `/api/v1/orders/${order.id}/payments/cash`, requester.cookie,
      {
        amount: 50_000,
        cashTendered: 50_000,
        allocations: [{ orderId: order.id, amount: 50_000 }],
        requestKey: "collect-before-settled-return",
      },
    );
    assert.equal(collected.status, 201);
    const cancelled = await requestJson(
      server, "POST", itemCancellationPath(order.id, line.id), requester.cookie,
      { quantity: 1, reason: "Cancel one unit before settlement" },
    );
    assert.equal(cancelled.status, 201);
    const result = itemCancellationOutput.parse(cancelled.body);
    assert.equal(result.order.status, "PAID");
    const [excessRefund] = result.refundRequests;
    assert.ok(excessRefund);
    assert.equal(excessRefund.amount, 20_000);
    const { allocationId } = excessRefund;

    const overSoldQuantity = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId,
      amount: 15_000,
      reason: "Attempt to return the cancelled unit too",
      returnedItems: [{ orderItemId: line.id, quantity: 2 }],
    });
    assert.equal(overSoldQuantity.status, 400);
    assert.equal(overSoldQuantity.body.error.code, "INVALID_INPUT");

    const laterCancellation = await requestJson(
      server, "POST", itemCancellationPath(order.id, line.id), requester.cookie,
      { quantity: 1, reason: "Cancel the sold unit after settlement" },
    );
    assert.equal(laterCancellation.status, 201);
    const laterResult = itemCancellationOutput.parse(laterCancellation.body);
    const [laterRefund] = laterResult.refundRequests;
    assert.ok(laterRefund);
    assert.deepEqual(laterRefund.returnedItems, [{ orderItemId: line.id, quantity: 1 }]);
    const rejected = await requestJson(
      server, "POST", refundRejectPath(laterRefund.id), approver.cookie,
      { approvalBasis: "Release the claim before entering the manual refund" },
    );
    assert.equal(rejected.status, 200);

    // First 15,000 VND request claims the single sold unit.
    const first = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId,
      amount: 15_000,
      reason: "Partial refund claiming returned item",
      returnedItems: [{ orderItemId: line.id, quantity: 1 }],
    });
    assert.equal(first.status, 201);
    const firstDto = createRefundRequestOutput.parse(first.body);

    // Second 15,000 VND request trying to claim the same unit again is refused.
    const overReturn = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId,
      amount: 15_000,
      reason: "Second partial refund attempting duplicate unit return",
      returnedItems: [{ orderItemId: line.id, quantity: 1 }],
    });
    assert.equal(overReturn.status, 400);
    assert.equal(overReturn.body.error.code, "INVALID_INPUT");

    // Monetary-only refund with no returned units still succeeds.
    const monetaryOnly = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId,
      amount: 15_000,
      reason: "Goodwill price adjustment without unit return",
      returnedItems: [],
    });
    assert.equal(monetaryOnly.status, 201);

    // Rejecting the first request releases both its monetary hold and its returned-unit claim.
    const rejectFirst = await requestJson(
      server,
      "POST",
      refundRejectPath(firstDto.id),
      approver.cookie,
      { approvalBasis: "Re-entering with corrected amount" },
    );
    assert.equal(rejectFirst.status, 200);

    const reclaimed = await requestJson(server, "POST", refundsPath, requester.cookie, {
      allocationId,
      amount: 15_000,
      reason: "Re-submitted partial refund claiming returned item",
      returnedItems: [{ orderItemId: line.id, quantity: 1 }],
    });
    assert.equal(reclaimed.status, 201);
  });
});
