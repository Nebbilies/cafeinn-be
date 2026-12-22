import assert from "node:assert/strict";
import test from "node:test";
import { createConnection } from "mariadb";
import { createApp } from "../src/app.ts";
import { createDatabaseOptions } from "../src/database/connection-options.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { transaction, type Transaction } from "../src/database/transaction.ts";
import {
  findConfirmedCollectionById,
  listConfirmedCollectionsForOrder,
} from "../src/modules/payments/payments.public.ts";
import {
  cashCollectionOutput,
  paymentSourcesWithActivityOutput,
  qrIntentOutput,
  reconciliationListOutput,
  reconciliationResolutionOutput,
} from "../src/modules/payments/payments.schema.ts";
import { collectionReportOutput } from "../src/modules/collection-refunds/collection-refunds.schema.ts";
import { hashPassword } from "../src/modules/auth/auth-password.ts";
import { buildVietQrPayload } from "../src/modules/payments/vietqr.ts";
import { formatOrderCode } from "../src/common/utils/order-code.ts";
import { hashWebhookPayload } from "../src/modules/payments/payment-webhook.ts";
import {
  currentShiftOutput,
  handoverPreviewOutput,
  shiftCloseOutput,
  shiftDetailOutput,
} from "../src/modules/shifts/shifts.schema.ts";
import {
  login,
  requestJson,
  waitForLockPoint,
  withArmedTransactions,
} from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import {
  postSignedWebhook,
  TEST_WEBHOOK_SECRET,
  type SePayTestPayload,
} from "./support/payment-webhook-fixture.ts";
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
  seedOrderLine,
  seedOrdersBase,
  seedOrderStaff,
  seedRental,
  seedRoom,
  withClosedShift,
} from "./support/orders-fixture.ts";
import { paymentsTestDatabaseUrl } from "./support/payments-test-database.ts";
import { withRollbackTrigger } from "./support/rollback-trigger.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
process.env.DATABASE_URL = paymentsTestDatabaseUrl(
  process.env.PAYMENTS_TEST_DATABASE_URL,
);

const db = getPrisma();
const QR_PAYMENT_CONFIG = {
  vietQrBankBin: "970422",
  vietQrAccountNumber: "0123456789",
  qrTtlSeconds: 600,
  webhookSecret: TEST_WEBHOOK_SECRET,
  webhookMaxDriftSeconds: 300,
};

type CashAllocationInput = {
  orderId?: number;
  eventSurchargeId?: number;
  roomRentalId?: number;
  amount: number;
};

function cashBody(
  amount: number,
  cashTendered: number,
  allocations: CashAllocationInput[],
  requestKey: string,
) {
  return { requestKey, amount, cashTendered, allocations };
}

function postCash(
  base: string,
  cookie: string,
  orderId: number,
  body: ReturnType<typeof cashBody>,
) {
  return requestJson(
    base,
    "POST",
    `/api/v1/orders/${orderId}/payments/cash`,
    cookie,
    body,
  );
}

function postQrIntent(
  base: string,
  cookie: string,
  orderId: number,
  body: { requestKey: string; amount?: number },
) {
  return requestJson(
    base,
    "POST",
    `/api/v1/orders/${orderId}/payments/qr-intents`,
    cookie,
    body,
  );
}

function getReconciliationList(
  base: string,
  cookie: string,
  query = "",
) {
  return requestJson(
    base,
    "GET",
    `/api/v1/payments/reconciliation${query}`,
    cookie,
  );
}

function postReconcile(
  base: string,
  cookie: string,
  transactionId: number,
  body: {
    reconciliationNote: string;
    allocations: CashAllocationInput[];
  },
) {
  return requestJson(
    base,
    "POST",
    `/api/v1/payments/${transactionId}/reconcile`,
    cookie,
    body,
  );
}

function createReconciliationCase(input: {
  amount: number;
  method?: "CASH" | "BANK_TRANSFER";
  receivedInShiftId?: number | null;
  bankReference?: string;
  transferContent?: string;
  reconciliationNote?: string;
  targetOrderId?: number;
}) {
  const method = input.method ?? "BANK_TRANSFER";
  return db.paymentTransaction.create({
    data: {
      receivedInShiftId: input.receivedInShiftId ?? null,
      kind: "COLLECTION",
      method,
      amount: input.amount,
      status: "RECONCILIATION_REQUIRED",
      cashTendered: method === "CASH" ? input.amount : null,
      bankReference: input.bankReference ?? null,
      transferContent: input.transferContent ?? null,
      targetOrderId: input.targetOrderId ?? null,
      reconciliationNote:
        input.reconciliationNote ?? "Awaiting manual reconciliation",
    },
  });
}

function readOrderCollectionReport(
  base: string,
  cookie: string,
  orderId: number,
  from: string,
  to: string,
) {
  const query = new URLSearchParams({
    from,
    to,
    orderId: String(orderId),
    pageSize: "50",
  });
  return requestJson(
    base,
    "GET",
    `/api/v1/collection-refund-reports?${query.toString()}`,
    cookie,
  );
}

function assertCompleteOrderReport(
  report: ReturnType<typeof collectionReportOutput.parse>,
  expected: {
    orderId: number;
    menuItemId: number;
    method: "CASH" | "BANK_TRANSFER";
    collected: string;
    totalItems: number;
    quantity: number;
    salesValue: string;
  },
) {
  assert.equal(report.dataStatus, "COMPLETE");
  assert.deepEqual(report.issues, []);
  assert.equal(report.summary.collected, expected.collected);
  assert.equal(report.summary.orderCount, 1);
  assert.equal(report.summary.fullyCollectedOrderCount, 1);
  assert.equal(report.summary.partiallyCollectedOrderCount, 0);
  assert.equal(report.summary.unclassifiedOrderCount, 0);
  const itemSource = report.summary.sources.find(
    (source) => source.source === "ORDER_ITEMS",
  );
  assert.equal(itemSource?.collected, expected.collected);
  assert.equal(report.pagination.totalItems, expected.totalItems);
  assert.equal(report.items.length, expected.totalItems);
  assert.ok(report.items.every((row) => row.orderId === expected.orderId));
  assert.ok(report.items.every((row) => row.method === expected.method));
  assert.equal(report.bestSellingItems.status, "COMPLETE");
  assert.deepEqual(report.bestSellingItems.items, [
    {
      menuItemId: expected.menuItemId,
      name: "POS coffee",
      quantity: expected.quantity,
      salesValue: expected.salesValue,
    },
  ]);
}

async function assertOrderReport(
  base: string,
  cookie: string,
  orderId: number,
  from: string,
  to: string,
  expected: Parameters<typeof assertCompleteOrderReport>[1],
) {
  const response = await readOrderCollectionReport(
    base,
    cookie,
    orderId,
    from,
    to,
  );
  assert.equal(response.status, 200);
  assertCompleteOrderReport(collectionReportOutput.parse(response.body), expected);
}

function pendingQrIntentCount(orderId: number) {
  return db.paymentTransaction.count({
    where: {
      targetOrderId: orderId,
      kind: "COLLECTION",
      method: "BANK_TRANSFER",
      status: "PENDING",
    },
  });
}

function readPaymentConfirmedAudit(transactionId: number) {
  return db.auditLog.findFirstOrThrow({
    where: {
      action: "PAYMENT_CONFIRMED",
      entityType: "PaymentTransaction",
      entityKey: { path: "$.id", equals: transactionId },
    },
  });
}

function readPaymentMismatchAudit(transactionId: number) {
  return db.auditLog.findFirstOrThrow({
    where: {
      action: "PAYMENT_MISMATCH",
      entityType: "PaymentTransaction",
      entityKey: { path: "$.id", equals: transactionId },
    },
  });
}

function webhookBody(
  overrides: Partial<SePayTestPayload> & {
    referenceCode: string;
    transferAmount: number;
  },
): SePayTestPayload {
  return {
    id: Math.floor(Math.random() * 1_000_000) + 1,
    transferType: "in",
    code: null,
    content: "",
    ...overrides,
  };
}

test("payment migration, null-shift handover, per-source breakdown, and public read seam", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(
    createApp({ paymentConfig: QR_PAYMENT_CONFIG }),
    context,
  );
  const fixture = await seedOrdersBase(db);
  const { cashier, floor } = await seedOrderStaff(db);
  const cashierSession = await login(base, cashier.username, ORDERS_STAFF_PASSWORD);
  const floorSession = await login(base, floor.username, ORDERS_STAFF_PASSWORD);

  await context.test(
    "payment_transactions supports nullable shift, unique request_key, target_order_id FK, and preserves tender check",
    async () => {
      const order = await seedOrder(db, { shiftId: fixture.shift.id, totalAmount: 50_000 });
      const firstNullKey = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: null,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 50_000,
          status: "RECONCILIATION_REQUIRED",
          requestKey: null,
          requestFingerprint: null,
          targetOrderId: order.id,
          expiresAt: addHours(POS_NOON, 1),
          webhookPayloadHash: "a".repeat(64),
          reconciliationNote: "Unmatched bank transfer",
        },
      });
      const secondNullKey = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: null,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 25_000,
          status: "RECONCILIATION_REQUIRED",
          requestKey: null,
          webhookPayloadHash: "b".repeat(64),
        },
      });
      assert.equal(firstNullKey.receivedInShiftId, null);
      assert.equal(secondNullKey.receivedInShiftId, null);

      const keyed = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: fixture.shift.id,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 10_000,
          status: "PENDING",
          requestKey: "idem-key-001",
          requestFingerprint: "f".repeat(64),
        },
      });
      await assert.rejects(() =>
        db.paymentTransaction.create({
          data: {
            receivedInShiftId: fixture.shift.id,
            kind: "COLLECTION",
            method: "BANK_TRANSFER",
            amount: 10_000,
            status: "PENDING",
            requestKey: "idem-key-001",
          },
        }),
      );
      await assert.rejects(() =>
        db.paymentTransaction.create({
          data: {
            receivedInShiftId: fixture.shift.id,
            kind: "COLLECTION",
            method: "CASH",
            amount: 20_000,
            status: "SUCCEEDED",
            cashTendered: 10_000,
          },
        }),
      );

      await assert.rejects(() => db.order.delete({ where: { id: order.id } }));

      const currentShift = currentShiftOutput.parse(
        (await requestJson(base, "GET", "/api/v1/shifts/current", cashierSession.cookie)).body,
      );
      const preview = handoverPreviewOutput.parse(
        (await requestJson(base, "GET", "/api/v1/shifts/handover-preview", cashierSession.cookie)).body,
      );
      assert.equal(currentShift.expectedCash, 0);
      assert.ok(
        currentShift.pendingHandover.reconciliationTransactions.some(
          (row) => row.id === firstNullKey.id && row.receivedInShiftId === null,
        ),
      );
      assert.ok(
        preview.pendingHandover.reconciliationTransactions.some(
          (row) => row.id === secondNullKey.id && row.receivedInShiftId === null,
        ),
      );

      await db.paymentTransaction.deleteMany({
        where: { id: { in: [firstNullKey.id, secondNullKey.id, keyed.id] } },
      });
      await db.order.delete({ where: { id: order.id } });
    },
  );

  await context.test(
    "GET /api/v1/orders/:orderId/payment-sources reports per-source breakdown and ignores non-succeeded collections",
    async () => {
      const extraRoom = await seedRoom(db, "P2", "POS room two");
      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        totalAmount: 195_000,
      });
      await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 3,
        cancelledQuantity: 1,
        unitPrice: 30_000,
      });
      const surchargeOne = await seedEventSurcharge(db, {
        areaId: fixture.area.id,
        orderId: order.id,
        amount: 25_000,
      });
      const surchargeTwo = await seedEventSurcharge(db, {
        areaId: fixture.area.id,
        orderId: order.id,
        amount: 30_000,
      });
      const rentalOne = await seedRental(db, {
        roomId: fixture.room.id,
        checkedInAt: addHours(POS_NOON, -2),
        checkedOutAt: POS_NOON,
        amount: 80_000,
      });
      const rentalTwo = await seedRental(db, {
        roomId: extraRoom.id,
        checkedInAt: POS_NOON,
      });
      await linkRentalToOrder(db, rentalOne.id, order.id);
      await linkRentalToOrder(db, rentalTwo.id, order.id);

      const itemTx = await seedCollection(db, {
        shiftId: fixture.shift.id,
        amount: 40_000,
        allocations: [{ orderId: order.id, amount: 40_000 }],
      });
      const surchargeTx = await seedCollection(db, {
        shiftId: fixture.shift.id,
        amount: 25_000,
        allocations: [{ eventSurchargeId: surchargeOne.id, amount: 25_000 }],
      });
      await seedCollection(db, {
        shiftId: fixture.shift.id,
        amount: 50_000,
        allocations: [{ roomRentalId: rentalOne.id, amount: 50_000 }],
      });
      await seedCollection(db, {
        shiftId: fixture.shift.id,
        amount: 20_000,
        status: "PENDING",
        allocations: [{ orderId: order.id, amount: 20_000 }],
      });
      await db.paymentTransaction.create({
        data: {
          receivedInShiftId: null,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 15_000,
          status: "RECONCILIATION_REQUIRED",
          paymentAllocations: {
            create: [{ eventSurchargeId: surchargeTwo.id, amount: 15_000 }],
          },
        },
      });
      await db.refundRequest.create({
        data: {
          allocationId: itemTx.paymentAllocations[0].id,
          amount: 15_000,
          reason: "Partial refund after service",
          status: "COMPLETED",
        },
      });

      const forbidden = await requestJson(
        base,
        "GET",
        `/api/v1/orders/${order.id}/payment-sources`,
        floorSession.cookie,
      );
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.body.error.code, "FORBIDDEN");

      const notFound = await requestJson(
        base,
        "GET",
        "/api/v1/orders/999999/payment-sources",
        cashierSession.cookie,
      );
      assert.equal(notFound.status, 404);
      assert.equal(notFound.body.error.code, "ORDER_NOT_FOUND");

      const ok = await requestJson(
        base,
        "GET",
        `/api/v1/orders/${order.id}/payment-sources`,
        cashierSession.cookie,
      );
      assert.equal(ok.status, 200);
      const breakdown = paymentSourcesWithActivityOutput.parse(ok.body);
      assert.equal(breakdown.totalAmount, 195_000);
      assert.equal(breakdown.collectedAmount, 115_000);
      assert.equal(breakdown.refundedAmount, 15_000);
      assert.equal(breakdown.dueAmount, 80_000);
      assert.deepEqual(breakdown.sources.items, {
        source: "ORDER_ITEMS",
        orderId: order.id,
        amount: 60_000,
        collectedAmount: 40_000,
        refundedAmount: 15_000,
        dueAmount: 20_000,
      });
      assert.equal(breakdown.sources.eventSurcharges[0].dueAmount, 0);
      assert.equal(breakdown.sources.eventSurcharges[1].dueAmount, 30_000);
      assert.equal(breakdown.sources.roomRentals[0].dueAmount, 30_000);
      assert.equal(breakdown.sources.roomRentals[1].amount, 0);
      assert.equal(breakdown.sources.roomRentals[1].dueAmount, 0);

      const confirmed = await transaction((tx) =>
        listConfirmedCollectionsForOrder(tx, order.id),
      );
      assert.equal(confirmed.length, 3);
      assert.ok(confirmed.every((row) => row.receivedInShiftId === fixture.shift.id));
      const one = await transaction((tx) =>
        findConfirmedCollectionById(tx, surchargeTx.id),
      );
      assert.equal(one?.amount, 25_000);
      assert.equal(one?.allocations[0]?.eventSurchargeId, surchargeOne.id);
    },
  );

  await context.test(
    "POST /api/v1/orders/:orderId/payments/cash records tender, change, settlement, idempotency, and audit evidence",
    async () => {
      const table = await seedDiningTable(db, {
        areaId: fixture.area.id,
        code: "C01",
      });
      await db.diningTable.update({
        where: { id: table.id },
        data: { occupancy: "OCCUPIED" },
      });
      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        diningTableId: table.id,
        totalAmount: 50_000,
      });
      const item = await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 3,
        cancelledQuantity: 1,
        preparedQuantity: 1,
        unitPrice: 25_000,
      });
      const body = cashBody(50_000, 100_000, [{ orderId: order.id, amount: 50_000 }], "cash-exact-0001");

      const first = await postCash(base, cashierSession.cookie, order.id, body);
      assert.equal(first.status, 201);
      assert.equal(first.headers.get("cache-control"), "private, no-store");
      const result = cashCollectionOutput.parse(first.body);
      assert.equal(result.replayed, false);
      assert.equal(result.change, 50_000);
      assert.equal(result.transaction.change, 50_000);
      assert.equal(result.transaction.method, "CASH");
      assert.equal(result.transaction.status, "SUCCEEDED");
      assert.equal(result.transaction.cashTendered, 100_000);
      assert.equal(result.transaction.receivedInShiftId, fixture.shift.id);
      assert.equal(result.transaction.targetOrderId, order.id);
      assert.equal(result.order.status, "PAID");
      assert.equal(result.order.dueAmount, 0);

      const stored = await db.paymentTransaction.findUniqueOrThrow({
        where: { requestKey: "cash-exact-0001" },
        include: { paymentAllocations: true },
      });
      assert.equal(stored.id, result.transactionId);
      assert.equal(stored.kind, "COLLECTION");
      assert.equal(stored.method, "CASH");
      assert.equal(stored.status, "SUCCEEDED");
      assert.equal(stored.amount, 50_000);
      assert.equal(stored.cashTendered, 100_000);
      assert.equal(stored.receivedInShiftId, fixture.shift.id);
      assert.equal(stored.targetOrderId, order.id);
      assert.equal(stored.requestFingerprint?.length, 64);
      assert.equal(stored.paymentAllocations.length, 1);
      assert.equal(stored.paymentAllocations[0].orderId, order.id);
      assert.equal(stored.paymentAllocations[0].amount, 50_000);
      assert.equal(stored.paymentAllocations[0].eventSurchargeId, null);
      assert.equal(stored.paymentAllocations[0].roomRentalId, null);

      const paidOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
      assert.equal(paidOrder.status, "PAID");
      const unchangedTable = await db.diningTable.findUniqueOrThrow({ where: { id: table.id } });
      assert.equal(unchangedTable.occupancy, "OCCUPIED");
      const unchangedItem = await db.orderItem.findUniqueOrThrow({ where: { id: item.id } });
      assert.equal(unchangedItem.preparedQuantity, 1);

      const audit = await readPaymentConfirmedAudit(stored.id);
      assert.equal(audit.employeeId, cashier.id);
      assert.deepEqual(audit.details, {
        fullyPaidOrderIds: [order.id],
        paidItems: [{ orderItemId: item.id, quantity: 2 }],
      });

      const replay = await postCash(base, cashierSession.cookie, order.id, body);
      assert.equal(replay.status, 200);
      const replayed = cashCollectionOutput.parse(replay.body);
      assert.equal(replayed.replayed, true);
      assert.equal(replayed.transactionId, stored.id);
      assert.equal(replayed.change, 50_000);
      assert.equal(
        await db.paymentTransaction.count({ where: { requestKey: "cash-exact-0001" } }),
        1,
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            action: "PAYMENT_CONFIRMED",
            entityType: "PaymentTransaction",
            entityKey: { path: "$.id", equals: stored.id },
          },
        }),
        1,
      );

      const conflict = await postCash(
        base,
        cashierSession.cookie,
        order.id,
        cashBody(50_000, 120_000, [{ orderId: order.id, amount: 50_000 }], "cash-exact-0001"),
      );
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error.code, "PAYMENT_REQUEST_CONFLICT");

      const alreadyPaid = await postCash(
        base,
        cashierSession.cookie,
        order.id,
        cashBody(50_000, 50_000, [{ orderId: order.id, amount: 50_000 }], "cash-already-paid"),
      );
      assert.equal(alreadyPaid.status, 409);
      assert.equal(alreadyPaid.body.error.code, "ORDER_ALREADY_PAID");
    },
  );

  await context.test(
    "cash collection supports partial payment, rejects over-allocation, and settles on final payment",
    async () => {
      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        totalAmount: 130_000,
      });
      const item = await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 2,
        unitPrice: 50_000,
      });
      const surcharge = await seedEventSurcharge(db, {
        areaId: fixture.area.id,
        orderId: order.id,
        amount: 30_000,
      });

      const partial = await postCash(
        base,
        cashierSession.cookie,
        order.id,
        cashBody(
          60_000,
          70_000,
          [
            { orderId: order.id, amount: 40_000 },
            { eventSurchargeId: surcharge.id, amount: 20_000 },
          ],
          "cash-partial-0001",
        ),
      );
      assert.equal(partial.status, 201);
      const partialResult = cashCollectionOutput.parse(partial.body);
      assert.equal(partialResult.change, 10_000);
      assert.equal(partialResult.order.status, "OPEN");
      assert.equal(partialResult.order.dueAmount, 70_000);
      assert.equal(partialResult.order.sources.items.dueAmount, 60_000);
      assert.equal(partialResult.order.sources.eventSurcharges[0].dueAmount, 10_000);
      const openOrder = await db.order.findUniqueOrThrow({ where: { id: order.id } });
      assert.equal(openOrder.status, "OPEN");
      const partialAudit = await readPaymentConfirmedAudit(partialResult.transactionId);
      assert.deepEqual(partialAudit.details, {
        fullyPaidOrderIds: [],
        paidItems: [],
      });

      const transactionsBefore = await db.paymentTransaction.count();
      const over = await postCash(
        base,
        cashierSession.cookie,
        order.id,
        cashBody(
          75_000,
          75_000,
          [
            { orderId: order.id, amount: 60_000 },
            { eventSurchargeId: surcharge.id, amount: 15_000 },
          ],
          "cash-over-0001",
        ),
      );
      assert.equal(over.status, 409);
      assert.equal(over.body.error.code, "PAYMENT_EXCEEDS_DUE");
      assert.equal(await db.paymentTransaction.count(), transactionsBefore);

      const final = await postCash(
        base,
        cashierSession.cookie,
        order.id,
        cashBody(
          70_000,
          70_000,
          [
            { orderId: order.id, amount: 60_000 },
            { eventSurchargeId: surcharge.id, amount: 10_000 },
          ],
          "cash-final-0001",
        ),
      );
      assert.equal(final.status, 201);
      const finalResult = cashCollectionOutput.parse(final.body);
      assert.equal(finalResult.change, 0);
      assert.equal(finalResult.order.status, "PAID");
      assert.equal(finalResult.order.dueAmount, 0);
      const finalAudit = await readPaymentConfirmedAudit(finalResult.transactionId);
      assert.deepEqual(finalAudit.details, {
        fullyPaidOrderIds: [order.id],
        paidItems: [{ orderItemId: item.id, quantity: 2 }],
      });
    },
  );

  await context.test(
    "cash collection settles a study-room order without checking out or marking the room ready or items prepared",
    async () => {
      const extraRoom = await seedRoom(db, "C01", "Cash collection room");
      const rental = await seedRental(db, {
        roomId: extraRoom.id,
        checkedInAt: addHours(POS_NOON, -2),
        checkedOutAt: POS_NOON,
        amount: 80_000,
      });
      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        roomRentalId: rental.id,
        totalAmount: 100_000,
      });
      await linkRentalToOrder(db, rental.id, order.id);
      const item = await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 20_000,
      });

      const response = await postCash(
        base,
        cashierSession.cookie,
        order.id,
        cashBody(
          100_000,
          100_000,
          [
            { orderId: order.id, amount: 20_000 },
            { roomRentalId: rental.id, amount: 80_000 },
          ],
          "cash-room-0001",
        ),
      );
      assert.equal(response.status, 201);
      const result = cashCollectionOutput.parse(response.body);
      assert.equal(result.order.status, "PAID");
      assert.equal(result.order.dueAmount, 0);
      const storedRental = await db.roomRental.findUniqueOrThrow({
        where: { id: rental.id },
      });
      assert.equal(storedRental.checkedOutAt?.toISOString(), POS_NOON.toISOString());
      assert.equal(storedRental.readyConfirmedAt, null);
      const storedItem = await db.orderItem.findUniqueOrThrow({ where: { id: item.id } });
      assert.equal(storedItem.preparedQuantity, 0);
    },
  );

  await context.test(
    "settling an order to PAID clears the OPEN-order blocker for a later explicit table release",
    async () => {
      const table = await seedDiningTable(db, {
        areaId: fixture.area.id,
        code: "C02",
      });
      await db.diningTable.update({
        where: { id: table.id },
        data: { occupancy: "OCCUPIED" },
      });
      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        diningTableId: table.id,
        totalAmount: 50_000,
      });
      await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        preparedQuantity: 1,
        unitPrice: 50_000,
      });

      const blocked = await requestJson(
        base,
        "POST",
        `/api/v1/tables/${table.id}/release`,
        cashierSession.cookie,
      );
      assert.equal(blocked.status, 409);
      assert.equal(blocked.body.error.code, "TABLE_HAS_OPEN_ORDER");

      const payment = await postCash(
        base,
        cashierSession.cookie,
        order.id,
        cashBody(50_000, 50_000, [{ orderId: order.id, amount: 50_000 }], "cash-release-0001"),
      );
      assert.equal(payment.status, 201);
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: table.id } })).occupancy,
        "OCCUPIED",
      );

      const released = await requestJson(
        base,
        "POST",
        `/api/v1/tables/${table.id}/release`,
        cashierSession.cookie,
      );
      assert.equal(released.status, 204);
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: table.id } })).occupancy,
        "VACANT",
      );
    },
  );

  await context.test(
    "cash collection rejects under-tender, missing shift, cancelled order, and double-source allocations",
    async () => {
      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        totalAmount: 50_000,
      });
      await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 50_000,
      });
      const before = await db.paymentTransaction.count();

      const under = await postCash(
        base,
        cashierSession.cookie,
        order.id,
        cashBody(50_000, 49_999, [{ orderId: order.id, amount: 50_000 }], "cash-under-0001"),
      );
      assert.equal(under.status, 400);
      assert.equal(under.body.error.code, "CASH_INSUFFICIENT");

      const { order: cancelledOrder } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 50_000,
        status: "CANCELLED",
      });
      const cancelled = await postCash(
        base,
        cashierSession.cookie,
        cancelledOrder.id,
        cashBody(50_000, 50_000, [{ orderId: cancelledOrder.id, amount: 50_000 }], "cash-cancelled-0001"),
      );
      assert.equal(cancelled.status, 409);
      assert.equal(cancelled.body.error.code, "ORDER_CANCELLED");

      await withClosedShift(db, fixture.shift.id, async () => {
        const noShift = await postCash(
          base,
          cashierSession.cookie,
          order.id,
          cashBody(50_000, 50_000, [{ orderId: order.id, amount: 50_000 }], "cash-no-shift-0001"),
        );
        assert.equal(noShift.status, 409);
        assert.equal(noShift.body.error.code, "SHIFT_NOT_OPEN");
      });
      assert.equal(await db.paymentTransaction.count(), before);

      const surcharge = await seedEventSurcharge(db, {
        areaId: fixture.area.id,
        orderId: order.id,
        amount: 10_000,
      });
      const existing = await seedCollection(db, {
        shiftId: fixture.shift.id,
        amount: 10_000,
        allocations: [{ orderId: order.id, amount: 10_000 }],
      });
      await assert.rejects(() =>
        db.paymentAllocation.create({
          data: {
            transactionId: existing.id,
            amount: 10_000,
            orderId: order.id,
            eventSurchargeId: surcharge.id,
          },
        }),
      );
      const dbCheck = await db.paymentAllocation.count({
        where: { transactionId: existing.id },
      });
      assert.equal(dbCheck, 1);
    },
  );

  await context.test(
    "concurrent cash collections serialize and concurrent duplicate request keys replay once",
    async () => {
      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        totalAmount: 50_000,
      });
      await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 50_000,
      });
      const firstBody = cashBody(50_000, 50_000, [{ orderId: order.id, amount: 50_000 }], "cash-race-0001");
      const secondBody = cashBody(50_000, 50_000, [{ orderId: order.id, amount: 50_000 }], "cash-race-0002");
      const [left, right] = await Promise.all([
        postCash(base, cashierSession.cookie, order.id, firstBody),
        postCash(base, cashierSession.cookie, order.id, secondBody),
      ]);
      const statuses = [left.status, right.status].sort((a, b) => a - b);
      assert.deepEqual(statuses, [201, 409]);
      const failure = left.status === 409 ? left : right;
      assert.ok(["ORDER_ALREADY_PAID", "PAYMENT_EXCEEDS_DUE"].includes(failure.body.error.code));
      assert.equal(
        await db.paymentTransaction.count({
          where: { kind: "COLLECTION", status: "SUCCEEDED", targetOrderId: order.id },
        }),
        1,
      );
      assert.equal(
        await db.paymentAllocation.count({ where: { orderId: order.id } }),
        1,
      );
      assert.equal((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status, "PAID");

      const duplicateOrder = await seedOrder(db, {
        shiftId: fixture.shift.id,
        totalAmount: 30_000,
      });
      await seedOrderItem(db, {
        orderId: duplicateOrder.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 30_000,
      });
      const duplicateBody = cashBody(
        30_000,
        50_000,
        [{ orderId: duplicateOrder.id, amount: 30_000 }],
        "cash-duplicate-0001",
      );
      const [duplicateLeft, duplicateRight] = await Promise.all([
        postCash(base, cashierSession.cookie, duplicateOrder.id, duplicateBody),
        postCash(base, cashierSession.cookie, duplicateOrder.id, duplicateBody),
      ]);
      assert.deepEqual(
        [duplicateLeft.status, duplicateRight.status].sort((a, b) => a - b),
        [200, 201],
      );
      const duplicateResults = [duplicateLeft, duplicateRight].map((response) =>
        cashCollectionOutput.parse(response.body),
      );
      assert.equal(duplicateResults[0].transactionId, duplicateResults[1].transactionId);
      assert.equal(
        duplicateResults.filter((result) => result.replayed).length,
        1,
      );
      assert.equal(
        await db.paymentTransaction.count({
          where: { requestKey: "cash-duplicate-0001" },
        }),
        1,
      );
      assert.equal(
        await db.paymentAllocation.count({ where: { orderId: duplicateOrder.id } }),
        1,
      );
    },
  );

  await context.test(
    "qr intent creation uses remaining due after partial cash, is idempotent, and never mutates order status or allocations",
    async () => {
      const { order } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 2,
        unitPrice: 50_000,
      });
      const partial = await postCash(
        base,
        cashierSession.cookie,
        order.id,
        cashBody(
          30_000,
          30_000,
          [{ orderId: order.id, amount: 30_000 }],
          "cash-qr-partial-0001",
        ),
      );
      assert.equal(partial.status, 201);
      const allocationsBefore = await db.paymentAllocation.count({
        where: { orderId: order.id },
      });
      assert.equal(allocationsBefore, 1);

      const before = Date.now();
      const response = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "qr-intent-0001",
      });
      const receivedAfter = Date.now();
      assert.equal(response.status, 201);
      const intent = qrIntentOutput.parse(response.body);
      assert.equal(intent.orderId, order.id);
      assert.equal(intent.orderCode, formatOrderCode(order.id));
      assert.equal(intent.amount, 70_000);
      assert.equal(intent.status, "PENDING");
      assert.equal(
        intent.transferContent,
        `${formatOrderCode(order.id)}T${intent.transactionId}`,
      );
      assert.equal(
        intent.qrPayload,
        buildVietQrPayload({
          bankBin: QR_PAYMENT_CONFIG.vietQrBankBin,
          accountNumber: QR_PAYMENT_CONFIG.vietQrAccountNumber,
          amount: 70_000,
          transferContent: intent.transferContent,
        }),
      );
      const expiresAt = Date.parse(intent.expiresAt);
      assert.ok(expiresAt >= before + QR_PAYMENT_CONFIG.qrTtlSeconds * 1000);
      assert.ok(expiresAt <= receivedAfter + QR_PAYMENT_CONFIG.qrTtlSeconds * 1000);

      const stored = await db.paymentTransaction.findUniqueOrThrow({
        where: { id: intent.transactionId },
        include: { paymentAllocations: true },
      });
      assert.equal(stored.kind, "COLLECTION");
      assert.equal(stored.method, "BANK_TRANSFER");
      assert.equal(stored.status, "PENDING");
      assert.equal(stored.amount, 70_000);
      assert.equal(stored.receivedInShiftId, fixture.shift.id);
      assert.equal(stored.targetOrderId, order.id);
      assert.equal(stored.transferContent, intent.transferContent);
      assert.equal(stored.requestKey, "qr-intent-0001");
      assert.equal(stored.requestFingerprint?.length, 64);
      assert.equal(stored.expiresAt?.toISOString(), intent.expiresAt);
      assert.equal(stored.paymentAllocations.length, 0);
      assert.equal(stored.bankReference, null);

      const orderAfter = await db.order.findUniqueOrThrow({
        where: { id: order.id },
      });
      assert.equal(orderAfter.status, "OPEN");
      assert.equal(orderAfter.totalAmount, 100_000);
      assert.equal(
        await db.paymentAllocation.count({ where: { orderId: order.id } }),
        allocationsBefore,
      );
      assert.equal(await pendingQrIntentCount(order.id), 1);

      const replay = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "qr-intent-0001",
      });
      assert.equal(replay.status, 200);
      const replayed = qrIntentOutput.parse(replay.body);
      assert.deepEqual(replayed, intent);
      assert.equal(await pendingQrIntentCount(order.id), 1);
      assert.equal(
        await db.paymentAllocation.count({ where: { orderId: order.id } }),
        allocationsBefore,
      );

      const conflict = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "qr-intent-0001",
        amount: 60_000,
      });
      assert.equal(conflict.status, 409);
      assert.equal(conflict.body.error.code, "PAYMENT_REQUEST_CONFLICT");
      assert.equal(await pendingQrIntentCount(order.id), 1);

      const explicit = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "qr-intent-0002",
        amount: 20_000,
      });
      assert.equal(explicit.status, 201);
      const explicitIntent = qrIntentOutput.parse(explicit.body);
      assert.equal(explicitIntent.amount, 20_000);
      assert.notEqual(intent.transferContent, explicitIntent.transferContent);
      assert.notEqual(intent.qrPayload, explicitIntent.qrPayload);
      const explicitReplay = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "qr-intent-0002",
        amount: 20_000,
      });
      assert.equal(explicitReplay.status, 200);
      assert.deepEqual(qrIntentOutput.parse(explicitReplay.body), explicitIntent);

      const over = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "qr-intent-over",
        amount: 70_001,
      });
      assert.equal(over.status, 409);
      assert.equal(over.body.error.code, "PAYMENT_EXCEEDS_DUE");
      assert.equal(
        await db.paymentTransaction.findUnique({
          where: { requestKey: "qr-intent-over" },
        }),
        null,
      );
      assert.equal(await pendingQrIntentCount(order.id), 2);
      const orderStillOpen = await db.order.findUniqueOrThrow({
        where: { id: order.id },
      });
      assert.equal(orderStillOpen.status, "OPEN");
      assert.equal(
        await db.paymentAllocation.count({ where: { orderId: order.id } }),
        allocationsBefore,
      );
      const sourcesPath = `/api/v1/orders/${order.id}/payment-sources`;
      const latest = await requestJson(base, "GET", sourcesPath, cashierSession.cookie);
      assert.deepEqual(paymentSourcesWithActivityOutput.parse(latest.body).qrIntent, explicitIntent);
      await db.paymentTransaction.update({
        where: { id: explicitIntent.transactionId },
        data: { expiresAt: new Date(Date.now() - 60_000) },
      });
      const tracked = await requestJson(base, "GET",
        `${sourcesPath}?transactionId=${explicitIntent.transactionId}`, cashierSession.cookie);
      assert.equal(paymentSourcesWithActivityOutput.parse(tracked.body).qrIntent?.status, "EXPIRED");

      const secondMatch = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "qr-intent-same-amount",
      });
      assert.equal(secondMatch.status, 201);
      const secondIntent = qrIntentOutput.parse(secondMatch.body);
      const ambiguous = await postSignedWebhook(base, webhookBody({
        referenceCode: "FT_AMBIGUOUS_INTENT",
        transferAmount: intent.amount,
        content: intent.orderCode,
      }));
      assert.equal(ambiguous.status, 200);
      const queued = await db.paymentTransaction.findUniqueOrThrow({
        where: { bankReference: "FT_AMBIGUOUS_INTENT" },
      });
      assert.equal(queued.status, "RECONCILIATION_REQUIRED");
      assert.match(queued.reconciliationNote ?? "", /multiple active qr intents/i);
      assert.deepEqual((await readPaymentMismatchAudit(queued.id)).details, {
        reasonCode: "AMBIGUOUS_INTENT",
        transactionId: queued.id,
        amount: intent.amount,
      });
      const matchingIds = [intent.transactionId, secondIntent.transactionId];
      assert.equal(await db.paymentTransaction.count({
        where: { id: { in: matchingIds }, status: "PENDING" },
      }), 2);
    },
  );

  await context.test(
    "qr intent creation rejects forbidden staff, missing orders, closed shifts, cancelled orders, and settled dues",
    async () => {
      const { order } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 50_000,
      });

      const forbidden = await postQrIntent(base, floorSession.cookie, order.id, {
        requestKey: "qr-forbidden-0001",
      });
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.body.error.code, "FORBIDDEN");

      const missing = await postQrIntent(base, cashierSession.cookie, 999_999, {
        requestKey: "qr-missing-order",
      });
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error.code, "ORDER_NOT_FOUND");

      const { order: cancelledOrder } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 50_000,
        status: "CANCELLED",
      });
      const cancelled = await postQrIntent(base, cashierSession.cookie, cancelledOrder.id, {
        requestKey: "qr-cancelled-0001",
      });
      assert.equal(cancelled.status, 409);
      assert.equal(cancelled.body.error.code, "ORDER_CANCELLED");

      const { order: paidOrder } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 50_000,
        status: "PAID",
      });
      const paid = await postQrIntent(base, cashierSession.cookie, paidOrder.id, {
        requestKey: "qr-paid-0001",
      });
      assert.equal(paid.status, 409);
      assert.equal(paid.body.error.code, "ORDER_ALREADY_PAID");

      const { order: settledOrder } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 30_000,
      });
      await seedCollection(db, {
        shiftId: fixture.shift.id,
        amount: 30_000,
        allocations: [{ orderId: settledOrder.id, amount: 30_000 }],
      });
      const settled = await postQrIntent(base, cashierSession.cookie, settledOrder.id, {
        requestKey: "qr-settled-0001",
      });
      assert.equal(settled.status, 409);
      assert.equal(settled.body.error.code, "ORDER_ALREADY_PAID");

      await withClosedShift(db, fixture.shift.id, async () => {
        const noShift = await postQrIntent(base, cashierSession.cookie, order.id, {
          requestKey: "qr-no-shift-0001",
        });
        assert.equal(noShift.status, 409);
        assert.equal(noShift.body.error.code, "SHIFT_NOT_OPEN");
      });
      assert.equal(
        await db.paymentTransaction.count({
          where: {
            requestKey: {
              in: [
                "qr-forbidden-0001",
                "qr-missing-order",
                "qr-cancelled-0001",
                "qr-paid-0001",
                "qr-settled-0001",
                "qr-no-shift-0001",
              ],
            },
          },
        }),
        0,
      );
      assert.equal(
        await db.paymentAllocation.count({ where: { orderId: order.id } }),
        0,
      );
      assert.equal(
        (await db.order.findUniqueOrThrow({ where: { id: order.id } })).status,
        "OPEN",
      );
    },
  );

  await context.test(
    "payment webhook confirms exact match across sources, keeps table/room/items untouched, and preserves QR intent replay",
    async () => {
      const extraRoom = await seedRoom(db, "W1", "Webhook room");
      const rental = await seedRental(db, {
        roomId: extraRoom.id,
        checkedInAt: addHours(POS_NOON, -2),
        checkedOutAt: POS_NOON,
        amount: 40_000,
      });
      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        roomRentalId: rental.id,
        totalAmount: 110_000,
      });
      await linkRentalToOrder(db, rental.id, order.id);
      const item = await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 2,
        unitPrice: 25_000,
      });
      const surcharge = await seedEventSurcharge(db, {
        areaId: fixture.area.id,
        orderId: order.id,
        amount: 20_000,
      });

      const created = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "wh-intent-full-0001",
      });
      assert.equal(created.status, 201);
      const intent = qrIntentOutput.parse(created.body);
      const raw = JSON.stringify(
        webhookBody({
          referenceCode: "FT_WH_FULL_0001",
          transferAmount: 110_000,
          code: null,
          content: `MBVCB.123456.${intent.orderCode.toLowerCase().replace("dh", "dh-")}.CT tu NGUYEN VAN A`,
        }),
      );
      const response = await postSignedWebhook(base, raw);
      assert.equal(response.status, 200);
      assert.deepEqual(await response.json(), { success: true });

      const stored = await db.paymentTransaction.findUniqueOrThrow({
        where: { id: intent.transactionId },
        include: { paymentAllocations: { orderBy: { id: "asc" } } },
      });
      assert.equal(stored.status, "SUCCEEDED");
      assert.equal(stored.bankReference, "FT_WH_FULL_0001");
      assert.equal(stored.receivedInShiftId, fixture.shift.id);
      assert.equal(stored.transferContent, intent.transferContent);
      assert.equal(
        stored.webhookPayloadHash,
        hashWebhookPayload(Buffer.from(raw, "utf8")),
      );
      assert.equal(stored.paymentAllocations.length, 3);
      assert.deepEqual(
        stored.paymentAllocations.map((a) => ({
          amount: a.amount,
          orderId: a.orderId,
          eventSurchargeId: a.eventSurchargeId,
          roomRentalId: a.roomRentalId,
        })),
        [
          { amount: 50_000, orderId: order.id, eventSurchargeId: null, roomRentalId: null },
          { amount: 20_000, orderId: null, eventSurchargeId: surcharge.id, roomRentalId: null },
          { amount: 40_000, orderId: null, eventSurchargeId: null, roomRentalId: rental.id },
        ],
      );

      assert.equal((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status, "PAID");
      assert.equal((await db.roomRental.findUniqueOrThrow({ where: { id: rental.id } })).readyConfirmedAt, null);
      assert.equal((await db.orderItem.findUniqueOrThrow({ where: { id: item.id } })).preparedQuantity, 0);

      const confirmedAudit = await readPaymentConfirmedAudit(stored.id);
      assert.equal(confirmedAudit.employeeId, null);
      assert.deepEqual(confirmedAudit.details, {
        fullyPaidOrderIds: [order.id],
        paidItems: [{ orderItemId: item.id, quantity: 2 }],
      });

      // QR intent replay still returns valid VietQR payload after confirmation.
      const replayIntent = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "wh-intent-full-0001",
      });
      assert.equal(replayIntent.status, 200);
      assert.equal(qrIntentOutput.parse(replayIntent.body).status, "SUCCEEDED");

      // Dining table stays OCCUPIED after webhook settlement.
      const table = await seedDiningTable(db, {
        areaId: fixture.area.id,
        code: "W01",
      });
      await db.diningTable.update({
        where: { id: table.id },
        data: { occupancy: "OCCUPIED" },
      });
      const dineInOrder = await seedOrder(db, {
        shiftId: fixture.shift.id,
        diningTableId: table.id,
        totalAmount: 30_000,
      });
      await seedOrderItem(db, {
        orderId: dineInOrder.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 30_000,
      });
      const dineInIntent = qrIntentOutput.parse(
        (
          await postQrIntent(base, cashierSession.cookie, dineInOrder.id, {
            requestKey: "wh-intent-table-0001",
          })
        ).body,
      );
      const dineInResponse = await postSignedWebhook(
        base,
        webhookBody({
          referenceCode: "FT_WH_TABLE_0001",
          transferAmount: 30_000,
          content: dineInIntent.orderCode,
        }),
      );
      assert.equal(dineInResponse.status, 200);
      assert.equal(
        (await db.order.findUniqueOrThrow({ where: { id: dineInOrder.id } })).status,
        "PAID",
      );
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: table.id } })).occupancy,
        "OCCUPIED",
      );
    },
  );

  await context.test(
    "payment webhook deduplicates sequential and concurrent duplicate bankReference deliveries",
    async () => {
      const { order } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 45_000,
      });
      const created = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "wh-intent-dedup-0001",
      });
      assert.equal(created.status, 201);
      const intent = qrIntentOutput.parse(created.body);
      const payload = webhookBody({
        referenceCode: "FT_WH_DUP_0001",
        transferAmount: 45_000,
        code: "",
        content: `CK ${intent.orderCode}`,
      });

      const [first, second] = await Promise.all([
        postSignedWebhook(base, payload),
        postSignedWebhook(base, payload),
      ]);
      assert.equal(first.status, 200);
      assert.equal(second.status, 200);
      assert.deepEqual(await first.json(), { success: true });
      assert.deepEqual(await second.json(), { success: true });

      const replay = await postSignedWebhook(base, payload);
      assert.equal(replay.status, 200);
      assert.deepEqual(await replay.json(), { success: true });

      assert.equal(
        await db.paymentTransaction.count({
          where: { bankReference: "FT_WH_DUP_0001" },
        }),
        1,
      );
      assert.equal(
        await db.paymentAllocation.count({ where: { orderId: order.id } }),
        1,
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            action: "PAYMENT_CONFIRMED",
            entityType: "PaymentTransaction",
            entityKey: { path: "$.id", equals: intent.transactionId },
          },
        }),
        1,
      );
      assert.equal(
        await db.paymentTransaction.count({
          where: { targetOrderId: order.id, status: "RECONCILIATION_REQUIRED" },
        }),
        0,
      );
    },
  );

  await context.test(
    "payment webhook rejects bad signature and stale timestamp with 401 without writing to DB",
    async () => {
      const before = await db.paymentTransaction.count();
      const nowSec = Math.floor(Date.now() / 1000);
      const badSig = await postSignedWebhook(
        base,
        webhookBody({
          referenceCode: "FT_WH_BADSIG",
          transferAmount: 50_000,
          content: "DH001",
        }),
        { secret: "wrong-webhook-secret-0123456789" },
      );
      assert.equal(badSig.status, 401);
      const stale = await postSignedWebhook(
        base,
        webhookBody({
          referenceCode: "FT_WH_STALE",
          transferAmount: 50_000,
          content: "DH001",
        }),
        { timestamp: nowSec - 301 },
      );
      assert.equal(stale.status, 401);
      assert.equal(await db.paymentTransaction.count(), before);
    },
  );

  await context.test(
    "payment webhook records reconciliation cases for wrong amount, unknown code, expired intent, paid and cancelled orders",
    async () => {
      const { order } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 50_000,
      });
      const created = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "wh-intent-mismatch-0001",
      });
      const intent = qrIntentOutput.parse(created.body);

      // Wrong amount
      const wrongAmountRaw = JSON.stringify(
        webhookBody({
          referenceCode: "FT_WH_WRONG_AMT",
          transferAmount: 40_000,
          content: intent.orderCode,
        }),
      );
      const wrongAmount = await postSignedWebhook(base, wrongAmountRaw);
      assert.equal(wrongAmount.status, 200);
      assert.deepEqual(await wrongAmount.json(), { success: true });
      const wrongRow = await db.paymentTransaction.findUniqueOrThrow({
        where: { bankReference: "FT_WH_WRONG_AMT" },
      });
      assert.equal(wrongRow.status, "RECONCILIATION_REQUIRED");
      assert.equal(wrongRow.targetOrderId, order.id);
      assert.equal(wrongRow.receivedInShiftId, fixture.shift.id);
      assert.equal(
        wrongRow.webhookPayloadHash,
        hashWebhookPayload(Buffer.from(wrongAmountRaw, "utf8")),
      );
      assert.equal(
        ((await readPaymentMismatchAudit(wrongRow.id)).details as { reasonCode: string }).reasonCode,
        "AMOUNT_MISMATCH",
      );
      assert.equal((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status, "OPEN");

      // Unknown order code
      const unknownCode = await postSignedWebhook(
        base,
        webhookBody({
          referenceCode: "FT_WH_UNKNOWN_CODE",
          transferAmount: 50_000,
          code: null,
          content: "MBVCB.999999.NOORDER.CT",
        }),
      );
      assert.equal(unknownCode.status, 200);
      const unknownCodeRow = await db.paymentTransaction.findUniqueOrThrow({
        where: { bankReference: "FT_WH_UNKNOWN_CODE" },
      });
      assert.equal(unknownCodeRow.status, "RECONCILIATION_REQUIRED");
      assert.equal(unknownCodeRow.targetOrderId, null);
      assert.equal(
        ((await readPaymentMismatchAudit(unknownCodeRow.id)).details as { reasonCode: string }).reasonCode,
        "ORDER_CODE_NOT_FOUND",
      );

      // Non-existent order ID
      const unknownOrder = await postSignedWebhook(
        base,
        webhookBody({
          referenceCode: "FT_WH_UNKNOWN_ORDER",
          transferAmount: 50_000,
          content: "DH999999",
        }),
      );
      assert.equal(unknownOrder.status, 200);
      const unknownOrderRow = await db.paymentTransaction.findUniqueOrThrow({
        where: { bankReference: "FT_WH_UNKNOWN_ORDER" },
      });
      assert.equal(unknownOrderRow.status, "RECONCILIATION_REQUIRED");
      assert.equal(unknownOrderRow.targetOrderId, null);
      assert.equal(
        ((await readPaymentMismatchAudit(unknownOrderRow.id)).details as { reasonCode: string }).reasonCode,
        "ORDER_NOT_FOUND",
      );

      // Expired intent
      await db.paymentTransaction.update({
        where: { id: intent.transactionId },
        data: { expiresAt: addHours(new Date(), -1) },
      });
      const expired = await postSignedWebhook(
        base,
        webhookBody({
          referenceCode: "FT_WH_EXPIRED",
          transferAmount: 50_000,
          content: intent.orderCode,
        }),
      );
      assert.equal(expired.status, 200);
      const expiredRow = await db.paymentTransaction.findUniqueOrThrow({
        where: { bankReference: "FT_WH_EXPIRED" },
      });
      assert.equal(expiredRow.status, "RECONCILIATION_REQUIRED");
      assert.equal(
        ((await readPaymentMismatchAudit(expiredRow.id)).details as { reasonCode: string }).reasonCode,
        "INTENT_EXPIRED",
      );
      assert.equal(
        (await db.paymentTransaction.findUniqueOrThrow({ where: { id: intent.transactionId } })).status,
        "PENDING",
      );

      // Already paid order
      const { order: paidOrder } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 50_000,
        status: "PAID",
      });
      const alreadyPaid = await postSignedWebhook(
        base,
        webhookBody({
          referenceCode: "FT_WH_PAID",
          transferAmount: 50_000,
          content: formatOrderCode(paidOrder.id),
        }),
      );
      assert.equal(alreadyPaid.status, 200);
      const paidRow = await db.paymentTransaction.findUniqueOrThrow({
        where: { bankReference: "FT_WH_PAID" },
      });
      assert.equal(paidRow.status, "RECONCILIATION_REQUIRED");
      assert.equal(
        ((await readPaymentMismatchAudit(paidRow.id)).details as { reasonCode: string }).reasonCode,
        "ORDER_ALREADY_PAID",
      );

      // Cancelled order
      const { order: cancelledOrder } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 50_000,
        status: "CANCELLED",
      });
      const cancelled = await postSignedWebhook(
        base,
        webhookBody({
          referenceCode: "FT_WH_CANCELLED",
          transferAmount: 50_000,
          content: formatOrderCode(cancelledOrder.id),
        }),
      );
      assert.equal(cancelled.status, 200);
      const cancelledRow = await db.paymentTransaction.findUniqueOrThrow({
        where: { bankReference: "FT_WH_CANCELLED" },
      });
      assert.equal(cancelledRow.status, "RECONCILIATION_REQUIRED");
      assert.equal(
        ((await readPaymentMismatchAudit(cancelledRow.id)).details as { reasonCode: string }).reasonCode,
        "ORDER_CANCELLED",
      );
    },
  );

  await context.test(
    "late webhook after shift close queues matched and mismatched transfers for reconciliation with null shift",
    async () => {
      const { order } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 60_000,
      });
      const created = await postQrIntent(base, cashierSession.cookie, order.id, {
        requestKey: "wh-intent-late-0001",
      });
      assert.equal(created.status, 201);
      const intent = qrIntentOutput.parse(created.body);

      await withClosedShift(db, fixture.shift.id, async () => {
        const matched = await postSignedWebhook(
          base,
          webhookBody({
            referenceCode: "FT_WH_LATE_MATCH",
            transferAmount: 60_000,
            content: intent.transferContent,
          }),
        );
        assert.equal(matched.status, 200);
        assert.deepEqual(await matched.json(), { success: true });

        const mismatched = await postSignedWebhook(
          base,
          webhookBody({
            referenceCode: "FT_WH_LATE_MISMATCH",
            transferAmount: 10_000,
            content: "UNKNOWN_MEMO",
          }),
        );
        assert.equal(mismatched.status, 200);
        assert.deepEqual(await mismatched.json(), { success: true });
      });

      const lateQueued = await db.paymentTransaction.findUniqueOrThrow({
        where: { bankReference: "FT_WH_LATE_MATCH" },
      });
      assert.equal(lateQueued.status, "RECONCILIATION_REQUIRED");
      assert.equal(lateQueued.receivedInShiftId, null);
      assert.equal(lateQueued.targetOrderId, order.id);
      assert.equal((await db.order.findUniqueOrThrow({ where: { id: order.id } })).status, "OPEN");

      const mismatchRow = await db.paymentTransaction.findUniqueOrThrow({
        where: { bankReference: "FT_WH_LATE_MISMATCH" },
      });
      assert.equal(mismatchRow.status, "RECONCILIATION_REQUIRED");
      assert.equal(mismatchRow.receivedInShiftId, null);
    },
  );

  const approvePermission = await db.permission.create({
    data: { code: "refunds.approve" },
  });
  const reportPermission = await db.permission.create({
    data: { code: "reports.read" },
  });
  const approverRole = await db.role.findUniqueOrThrow({
    where: { name: "EVENT_STAFF" },
  });
  await db.rolePermission.createMany({
    data: [
      { roleId: approverRole.id, permissionId: approvePermission.id },
      { roleId: approverRole.id, permissionId: reportPermission.id },
    ],
  });
  const approverEmployee = await db.employee.create({
    data: {
      username: "payments-approver",
      fullName: "Payments approver",
      email: "payments-approver@example.test",
      passwordHash: await hashPassword(ORDERS_STAFF_PASSWORD),
      status: "ACTIVE",
      employeeRoles: { create: { roleId: approverRole.id } },
    },
  });
  const approverSession = await login(
    base,
    approverEmployee.username,
    ORDERS_STAFF_PASSWORD,
  );
  const secondApproverEmployee = await db.employee.create({
    data: {
      username: "payments-approver-2",
      fullName: "Payments approver two",
      email: "payments-approver-2@example.test",
      passwordHash: await hashPassword(ORDERS_STAFF_PASSWORD),
      status: "ACTIVE",
      employeeRoles: { create: { roleId: approverRole.id } },
    },
  });
  const secondApproverSession = await login(
    base,
    secondApproverEmployee.username,
    ORDERS_STAFF_PASSWORD,
  );

  await context.test("a received transfer blocks new collections even when order settlement fails", async () => {
    const { order } = await seedOrderLine(db, {
      shiftId: fixture.shift.id,
      menuItemId: fixture.menuItem.id,
      quantity: 1,
      unitPrice: 60_000,
    });
    const created = await postQrIntent(base, cashierSession.cookie, order.id, {
      requestKey: "qr-settlement-failure",
    });
    assert.equal(created.status, 201);
    const intent = qrIntentOutput.parse(created.body);
    const webhook = webhookBody({
      referenceCode: "FT_SETTLEMENT_FAILURE",
      transferAmount: 60_000,
      content: intent.transferContent,
    });
    const url = paymentsTestDatabaseUrl(process.env.PAYMENTS_TEST_DATABASE_URL);
    const connection = await createConnection(createDatabaseOptions(url));
    let signalSettling!: () => void;
    let releaseSettlement!: () => void;
    const settling = new Promise<void>((resolve) => { signalSettling = resolve; });
    const proceed = new Promise<void>((resolve) => { releaseSettlement = resolve; });
    let lockCount = 0;
    function arm(tx: Transaction): Transaction {
      return new Proxy(tx, {
        get(target, key, receiver) {
          if (key !== "$queryRaw") return Reflect.get(target, key, receiver);
          return async (
            query: TemplateStringsArray | { sql: string; values: unknown[] },
            ...values: unknown[]
          ) => {
            const sql = "sql" in query ? query.sql : query.join("?");
            const parameters = "sql" in query ? query.values : values;
            const result = await target.$queryRaw(query as TemplateStringsArray, ...values);
            if (sql.includes("FROM payment_transactions") && /\bFOR\s+UPDATE\b/i.test(sql)
              && parameters.includes(intent.transactionId)) {
              lockCount += 1;
              if (lockCount === 2) {
                signalSettling();
                await proceed;
              }
            }
            return result;
          };
        },
      });
    }
    const charge = () => postCash(base, cashierSession.cookie, order.id,
      cashBody(60_000, 60_000, [{ orderId: order.id, amount: 60_000 }], "cash-after-bank-transfer"));
    await withRollbackTrigger(connection, async () => {
      await withArmedTransactions(arm, async () => {
        const worker = postSignedWebhook(base, webhook);
        try {
          await waitForLockPoint(settling, worker, "recorded QR settlement");
          const competingCash = await charge();
          assert.equal(competingCash.status, 409);
          assert.equal(competingCash.body.error.code, "PAYMENT_RECONCILIATION_REQUIRED");
        } finally {
          releaseSettlement();
          await Promise.allSettled([worker]);
        }
        assert.equal((await worker).status, 200);
      });
    }, "PAYMENT_CONFIRMED");

    const sourcesPath = `/api/v1/orders/${order.id}/payment-sources?transactionId=${intent.transactionId}`;
    const open = await requestJson(base, "GET", sourcesPath, cashierSession.cookie);
    const pending = paymentSourcesWithActivityOutput.parse(open.body);
    assert.equal(pending.status, "OPEN");
    assert.equal(pending.dueAmount, 60_000);
    assert.equal(pending.qrIntent?.status, "RECONCILIATION_REQUIRED");
    assert.deepEqual(pending.reconciliationTransactions, [
      { transactionId: intent.transactionId, method: "BANK_TRANSFER", amount: 60_000 },
    ]);
    assert.equal((await charge()).body.error.code, "PAYMENT_RECONCILIATION_REQUIRED");
    const newQr = await postQrIntent(base, cashierSession.cookie, order.id, {
      requestKey: "qr-after-bank-transfer",
    });
    assert.equal(newQr.status, 409);
    assert.equal(newQr.body.error.code, "PAYMENT_RECONCILIATION_REQUIRED");
    assert.equal((await postSignedWebhook(base, webhook)).status, 200);
    const mismatch = await readPaymentMismatchAudit(intent.transactionId);
    assert.equal((mismatch.details as { reasonCode: string }).reasonCode, "POST_CONFIRMATION_UPDATE_FAILED");

    const resolution = await postReconcile(base, approverSession.cookie, intent.transactionId, {
      reconciliationNote: "Bank transfer verified",
      allocations: [{ orderId: order.id, amount: 60_000 }],
    });
    assert.equal(resolution.status, 200);
    const settled = await requestJson(base, "GET", sourcesPath, cashierSession.cookie);
    const paid = paymentSourcesWithActivityOutput.parse(settled.body);
    assert.equal(paid.status, "PAID");
    assert.equal(paid.dueAmount, 0);
    assert.equal(paid.qrIntent?.status, "SUCCEEDED");
    assert.deepEqual(paid.reconciliationTransactions, []);
    assert.equal(await db.paymentAllocation.count({ where: { orderId: order.id } }), 1);
    assert.equal(await db.auditLog.count({ where: {
      action: "PAYMENT_CONFIRMED",
      entityType: "PaymentTransaction",
      entityKey: { path: "$.id", equals: intent.transactionId },
    } }), 1);
  });

  await context.test("recording a returned bank transfer releases the order only after all cases close", async () => {
    const { order } = await seedOrderLine(db, {
      shiftId: fixture.shift.id,
      menuItemId: fixture.menuItem.id,
      quantity: 1,
      unitPrice: 100_000,
    });
    const originalQr = { requestKey: "qr-before-return" };
    const created = await postQrIntent(base, cashierSession.cookie, order.id, originalQr);
    assert.equal(created.status, 201);
    const intent = qrIntentOutput.parse(created.body);
    const transfer = webhookBody({
      referenceCode: "FT_UNALLOCATABLE_150",
      transferAmount: 150_000,
      content: formatOrderCode(order.id),
    });
    assert.equal((await postSignedWebhook(base, transfer)).status, 200);
    const first = await db.paymentTransaction.findUniqueOrThrow({
      where: { bankReference: transfer.referenceCode },
    });
    await withClosedShift(db, fixture.shift.id, async () => {
      const matched = await postSignedWebhook(base, webhookBody({
        transferAmount: 100_000,
        content: intent.transferContent,
        referenceCode: "FT_RETURNED_QR",
      }));
      assert.equal(matched.status, 200);
    });
    const charge = () => postCash(base, cashierSession.cookie, order.id,
      cashBody(100_000, 100_000, [{ orderId: order.id, amount: 100_000 }], "cash-after-return"));
    const createQr = () => postQrIntent(base, cashierSession.cookie, order.id, {
      requestKey: "qr-after-return",
    });
    const returnCase = (transactionId: number, returnReference: string, cookie = approverSession.cookie) =>
      requestJson(base, "POST", `/api/v1/payments/${transactionId}/record-return`, cookie, { returnReference });

    assert.equal((await charge()).body.error.code, "PAYMENT_RECONCILIATION_REQUIRED");
    assert.equal((await createQr()).body.error.code, "PAYMENT_RECONCILIATION_REQUIRED");
    assert.equal((await returnCase(first.id, "RETURN-150", cashierSession.cookie)).status, 403);
    assert.equal((await returnCase(first.id, "   ")).status, 400);

    const returns = await Promise.all([
      returnCase(first.id, " RETURN-150 "),
      returnCase(first.id, " RETURN-150 ", secondApproverSession.cookie),
    ]);
    const winner = returns.findIndex(({ status }) => status === 200);
    assert.notEqual(winner, -1);
    assert.equal(returns[1 - winner].status, 409);
    assert.equal(returns[1 - winner].body.error.code, "PAYMENT_NOT_RECONCILABLE");
    assert.deepEqual(returns[winner].body, {
      transactionId: first.id, status: "RETURNED", returnReference: "RETURN-150",
    });
    assert.equal((await charge()).body.error.code, "PAYMENT_RECONCILIATION_REQUIRED");
    assert.equal((await postSignedWebhook(base, transfer)).status, 200);
    const preserved = await db.paymentTransaction.findUniqueOrThrow({ where: { id: first.id } });
    assert.equal(preserved.status, "RETURNED");
    assert.equal(preserved.bankReference, first.bankReference);
    assert.equal(preserved.reconciliationNote, first.reconciliationNote);
    assert.equal(await db.paymentAllocation.count({ where: { transactionId: first.id } }), 0);
    const audit = await db.auditLog.findFirstOrThrow({ where: {
      action: "RECORD_UPDATED",
      entityType: "PaymentTransaction",
      entityKey: { path: "$.id", equals: first.id },
    } });
    assert.equal(audit.employeeId, [approverEmployee.id, secondApproverEmployee.id][winner]);
    assert.equal((audit.details as { returnReference: string }).returnReference, "RETURN-150");

    await withClosedShift(db, fixture.shift.id, async () => {
      assert.equal((await returnCase(intent.transactionId, "RETURN-100")).status, 200);
    });
    const sources = await requestJson(base, "GET",
      `/api/v1/orders/${order.id}/payment-sources?transactionId=${intent.transactionId}`, cashierSession.cookie);
    const payable = paymentSourcesWithActivityOutput.parse(sources.body);
    assert.equal(payable.status, "OPEN");
    assert.equal(payable.dueAmount, 100_000);
    assert.deepEqual(payable.reconciliationTransactions, []);
    assert.equal(payable.qrIntent, null);
    assert.equal((await postQrIntent(base, cashierSession.cookie, order.id, originalQr)).body.error.code,
      "PAYMENT_REQUEST_CONFLICT");
    assert.equal((await createQr()).status, 201);
    const collected = await charge();
    assert.equal(collected.status, 201);
    assert.equal(cashCollectionOutput.parse(collected.body).order.status, "PAID");
  });

  await context.test(
    "reconciliation queue paginates RECONCILIATION_REQUIRED cases in a stable RepeatableRead snapshot",
    async () => {
      const future = new Date("2030-01-01T00:00:00.000Z");
      const futureAt = (offsetMs: number) => new Date(future.getTime() + offsetMs);
      const newer = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: fixture.shift.id,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 11_000,
          status: "RECONCILIATION_REQUIRED",
          bankReference: "FT_QUEUE_001",
          transferContent: "MEMO QUEUE ONE",
          reconciliationNote: "Queue one",
          createdAt: futureAt(3_000),
        },
      });
      const tieA = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: null,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 12_000,
          status: "RECONCILIATION_REQUIRED",
          bankReference: "FT_QUEUE_002",
          transferContent: "MEMO QUEUE TWO",
          reconciliationNote: "Queue two",
          createdAt: futureAt(1_000),
        },
      });
      const tieB = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: fixture.shift.id,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 13_000,
          status: "RECONCILIATION_REQUIRED",
          bankReference: "FT_QUEUE_003",
          transferContent: "MEMO QUEUE THREE",
          reconciliationNote: "Queue three",
          createdAt: futureAt(1_000),
        },
      });
      await db.paymentTransaction.create({
        data: {
          receivedInShiftId: fixture.shift.id,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 7_000,
          status: "SUCCEEDED",
          bankReference: "FT_QUEUE_SUCCEEDED",
          createdAt: futureAt(5_000),
        },
      });
      await db.paymentTransaction.create({
        data: {
          receivedInShiftId: fixture.shift.id,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 8_000,
          status: "PENDING",
          requestKey: "queue-pending-0001",
          requestFingerprint: "a".repeat(64),
          createdAt: futureAt(6_000),
        },
      });

      const total = await db.paymentTransaction.count({
        where: { status: "RECONCILIATION_REQUIRED" },
      });
      const firstPageResponse = await getReconciliationList(
        base,
        approverSession.cookie,
        "?page=1&pageSize=3",
      );
      assert.equal(firstPageResponse.status, 200);
      const firstPage = reconciliationListOutput.parse(firstPageResponse.body);
      assert.deepEqual(
        firstPage.items.map((item) => item.transactionId),
        [newer.id, tieB.id, tieA.id],
      );
      assert.deepEqual(firstPage.pagination, {
        page: 1,
        pageSize: 3,
        totalItems: total,
        totalPages: Math.ceil(total / 3),
      });
      const firstItem = firstPage.items[0];
      assert.equal(firstItem.method, "BANK_TRANSFER");
      assert.equal(firstItem.amount, 11_000);
      assert.equal(firstItem.bankReference, "FT_QUEUE_001");
      assert.equal(firstItem.transferContent, "MEMO QUEUE ONE");
      assert.equal(firstItem.receivedInShiftId, fixture.shift.id);
      assert.equal(firstItem.reconciliationNote, "Queue one");
      assert.equal(firstItem.createdAt, futureAt(3_000).toISOString());
      assert.match(firstItem.updatedAt, /^\d{4}-\d{2}-\d{2}T/);

      const secondPageResponse = await getReconciliationList(
        base,
        approverSession.cookie,
        "?page=2&pageSize=3",
      );
      assert.equal(secondPageResponse.status, 200);
      const secondPage = reconciliationListOutput.parse(secondPageResponse.body);
      assert.equal(secondPage.pagination.totalItems, total);
      const firstPageIds = new Set(firstPage.items.map((item) => item.transactionId));
      assert.ok(
        secondPage.items.every((item) => !firstPageIds.has(item.transactionId)),
        "consecutive pages never repeat a reconciliation case",
      );

      let firstRead = false;
      let movedOut = false;
      try {
        await withArmedTransactions(
          (tx) =>
            new Proxy(tx, {
              get(target, property, receiver) {
                if (property !== "paymentTransaction") {
                  return Reflect.get(target, property, receiver);
                }
                const model = Reflect.get(target, property, receiver);
                return new Proxy(model, {
                  get(modelTarget, modelProperty, modelReceiver) {
                    if (modelProperty !== "findMany" && modelProperty !== "count") {
                      return Reflect.get(modelTarget, modelProperty, modelReceiver);
                    }
                    return async (args: unknown) => {
                      const result =
                        modelProperty === "findMany"
                          ? await modelTarget.findMany(
                              args as Parameters<typeof modelTarget.findMany>[0],
                            )
                          : await modelTarget.count(
                              args as Parameters<typeof modelTarget.count>[0],
                            );
                      if (!firstRead) {
                        firstRead = true;
                        await db.paymentTransaction.update({
                          where: { id: newer.id },
                          data: { status: "SUCCEEDED" },
                        });
                        movedOut = true;
                      }
                      return result;
                    };
                  },
                });
              },
            }),
          async () => {
            const response = await getReconciliationList(
              base,
              approverSession.cookie,
              "?pageSize=50",
            );
            assert.equal(response.status, 200);
            const page = reconciliationListOutput.parse(response.body);
            assert.equal(page.pagination.totalItems, total);
            const ids = new Set(page.items.map((item) => item.transactionId));
            assert.ok(ids.has(newer.id), "the snapshot keeps the original row");
            assert.ok(ids.has(tieA.id));
            assert.ok(ids.has(tieB.id));
          },
        );
      } finally {
        if (movedOut) {
          await db.paymentTransaction.update({
            where: { id: newer.id },
            data: { status: "RECONCILIATION_REQUIRED" },
          });
        }
      }
      assert.equal(firstRead, true);
    },
  );

  await context.test(
    "manual reconciliation resolves a null-shift bank transfer once, stamps the open shift, and audits settlement",
    async () => {
      const table = await seedDiningTable(db, {
        areaId: fixture.area.id,
        code: "RC1",
      });
      await db.diningTable.update({
        where: { id: table.id },
        data: { occupancy: "OCCUPIED" },
      });
      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        diningTableId: table.id,
        totalAmount: 50_000,
      });
      const item = await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 2,
        preparedQuantity: 1,
        unitPrice: 25_000,
      });
      const reconciliation = await createReconciliationCase({
        amount: 50_000,
        method: "BANK_TRANSFER",
        receivedInShiftId: null,
        bankReference: "FT_RECON_ONE_001",
        transferContent: "MBVCB DH memo",
        targetOrderId: order.id,
      });
      const body = {
        reconciliationNote: "  Matched to order  ",
        allocations: [{ orderId: order.id, amount: 50_000 }],
      };

      const forbidden = await postReconcile(
        base,
        cashierSession.cookie,
        reconciliation.id,
        body,
      );
      assert.equal(forbidden.status, 403);
      assert.equal(forbidden.body.error.code, "FORBIDDEN");
      assert.equal(
        (await db.paymentTransaction.findUniqueOrThrow({
          where: { id: reconciliation.id },
        })).status,
        "RECONCILIATION_REQUIRED",
      );

      const response = await postReconcile(
        base,
        approverSession.cookie,
        reconciliation.id,
        body,
      );
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const result = reconciliationResolutionOutput.parse(response.body);
      assert.equal(result.transactionId, reconciliation.id);
      assert.equal(result.status, "SUCCEEDED");
      assert.equal(result.method, "BANK_TRANSFER");
      assert.equal(result.amount, 50_000);
      assert.equal(result.bankReference, "FT_RECON_ONE_001");
      assert.equal(result.transferContent, "MBVCB DH memo");
      assert.equal(result.receivedInShiftId, fixture.shift.id);
      assert.equal(result.reconciliationNote, "Matched to order");
      assert.deepEqual(result.fullyPaidOrderIds, [order.id]);
      assert.equal(result.allocations.length, 1);
      assert.deepEqual(
        {
          amount: result.allocations[0].amount,
          orderId: result.allocations[0].orderId,
          eventSurchargeId: result.allocations[0].eventSurchargeId,
          roomRentalId: result.allocations[0].roomRentalId,
        },
        {
          amount: 50_000,
          orderId: order.id,
          eventSurchargeId: null,
          roomRentalId: null,
        },
      );

      const stored = await db.paymentTransaction.findUniqueOrThrow({
        where: { id: reconciliation.id },
        include: { paymentAllocations: true },
      });
      assert.equal(stored.status, "SUCCEEDED");
      assert.equal(stored.receivedInShiftId, fixture.shift.id);
      assert.equal(stored.reconciliationNote, "Matched to order");
      assert.equal(stored.bankReference, "FT_RECON_ONE_001");
      assert.equal(stored.paymentAllocations.length, 1);
      assert.equal(stored.paymentAllocations[0].amount, 50_000);
      assert.equal(stored.paymentAllocations[0].orderId, order.id);
      assert.equal(
        (await db.order.findUniqueOrThrow({ where: { id: order.id } })).status,
        "PAID",
      );
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: table.id } })).occupancy,
        "OCCUPIED",
      );
      assert.equal(
        (await db.orderItem.findUniqueOrThrow({ where: { id: item.id } })).preparedQuantity,
        1,
      );
      const audit = await readPaymentConfirmedAudit(reconciliation.id);
      assert.equal(audit.employeeId, approverEmployee.id);
      assert.deepEqual(audit.details, {
        fullyPaidOrderIds: [order.id],
        paidItems: [{ orderItemId: item.id, quantity: 2 }],
      });

      const repeat = await postReconcile(
        base,
        approverSession.cookie,
        reconciliation.id,
        body,
      );
      assert.equal(repeat.status, 409);
      assert.equal(repeat.body.error.code, "PAYMENT_NOT_RECONCILABLE");
      assert.equal(
        await db.paymentAllocation.count({
          where: { transactionId: reconciliation.id },
        }),
        1,
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            action: "PAYMENT_CONFIRMED",
            entityType: "PaymentTransaction",
            entityKey: { path: "$.id", equals: reconciliation.id },
          },
        }),
        1,
      );
    },
  );

  await context.test(
    "manual reconciliation resolves a CASH case preserving its existing shift and keeps a partially paid order OPEN",
    async () => {
      const historicalShift = await db.cashierShift.create({
        data: {
          employeeId: fixture.employee.id,
          openedAt: addHours(POS_NOON, -5),
          closedAt: addHours(POS_NOON, -4),
          countedCash: 0,
        },
      });
      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        totalAmount: 50_000,
      });
      await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 2,
        unitPrice: 15_000,
      });
      const surcharge = await seedEventSurcharge(db, {
        areaId: fixture.area.id,
        orderId: order.id,
        amount: 20_000,
      });
      const reconciliation = await createReconciliationCase({
        amount: 20_000,
        method: "CASH",
        receivedInShiftId: historicalShift.id,
        transferContent: "Cash mismatch",
        targetOrderId: order.id,
      });
      const response = await postReconcile(
        base,
        approverSession.cookie,
        reconciliation.id,
        {
          reconciliationNote: "Cash matched to event surcharge",
          allocations: [{ eventSurchargeId: surcharge.id, amount: 20_000 }],
        },
      );
      assert.equal(response.status, 200);
      const result = reconciliationResolutionOutput.parse(response.body);
      assert.equal(result.method, "CASH");
      assert.equal(result.receivedInShiftId, historicalShift.id);
      assert.deepEqual(result.fullyPaidOrderIds, []);
      const stored = await db.paymentTransaction.findUniqueOrThrow({
        where: { id: reconciliation.id },
        include: { paymentAllocations: true },
      });
      assert.equal(stored.status, "SUCCEEDED");
      assert.equal(stored.receivedInShiftId, historicalShift.id);
      assert.equal(stored.paymentAllocations.length, 1);
      assert.equal(stored.paymentAllocations[0].eventSurchargeId, surcharge.id);
      assert.equal(
        (await db.order.findUniqueOrThrow({ where: { id: order.id } })).status,
        "OPEN",
      );
      const audit = await readPaymentConfirmedAudit(reconciliation.id);
      assert.equal(audit.employeeId, approverEmployee.id);
      assert.deepEqual(audit.details, {
        fullyPaidOrderIds: [],
        paidItems: [],
      });
      const sources = await requestJson(
        base,
        "GET",
        `/api/v1/orders/${order.id}/payment-sources`,
        cashierSession.cookie,
      );
      assert.equal(sources.status, 200);
      const breakdown = paymentSourcesWithActivityOutput.parse(sources.body);
      assert.equal(breakdown.status, "OPEN");
      assert.equal(breakdown.sources.items.dueAmount, 30_000);
      assert.equal(breakdown.sources.eventSurcharges[0].dueAmount, 0);
    },
  );

  await context.test(
    "manual reconciliation rejects missing, non-reconcilable, over-allocated, mismatched, and closed-shift cases without side effects",
    async () => {
      const missing = await postReconcile(
        base,
        approverSession.cookie,
        2_147_483_647,
        {
          reconciliationNote: "Missing case",
          allocations: [{ orderId: 1, amount: 10_000 }],
        },
      );
      assert.equal(missing.status, 404);
      assert.equal(missing.body.error.code, "PAYMENT_TRANSACTION_NOT_FOUND");

      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        totalAmount: 30_000,
      });
      await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 30_000,
      });
      const reconciliation = await createReconciliationCase({
        amount: 40_000,
        method: "BANK_TRANSFER",
        receivedInShiftId: fixture.shift.id,
        bankReference: "FT_RECON_REJECT_001",
        targetOrderId: order.id,
      });
      const mismatch = await postReconcile(
        base,
        approverSession.cookie,
        reconciliation.id,
        {
          reconciliationNote: "Missing allocation amount",
          allocations: [{ orderId: order.id, amount: 30_000 }],
        },
      );
      assert.equal(mismatch.status, 400);
      assert.equal(mismatch.body.error.code, "INVALID_INPUT");
      const over = await postReconcile(
        base,
        approverSession.cookie,
        reconciliation.id,
        {
          reconciliationNote: "Too much for due",
          allocations: [{ orderId: order.id, amount: 40_000 }],
        },
      );
      assert.equal(over.status, 409);
      assert.equal(over.body.error.code, "PAYMENT_EXCEEDS_DUE");
      const unknownSource = await postReconcile(
        base,
        approverSession.cookie,
        reconciliation.id,
        {
          reconciliationNote: "Unknown surcharge",
          allocations: [{ eventSurchargeId: 2_147_483_647, amount: 40_000 }],
        },
      );
      assert.equal(unknownSource.status, 400);
      assert.equal(unknownSource.body.error.code, "INVALID_INPUT");
      const paidOrder = await seedOrder(db, {
        shiftId: fixture.shift.id,
        status: "PAID",
        totalAmount: 40_000,
      });
      await seedOrderItem(db, {
        orderId: paidOrder.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 40_000,
      });
      const paidTarget = await postReconcile(
        base,
        approverSession.cookie,
        reconciliation.id,
        {
          reconciliationNote: "Already paid target",
          allocations: [{ orderId: paidOrder.id, amount: 40_000 }],
        },
      );
      assert.equal(paidTarget.status, 409);
      assert.equal(paidTarget.body.error.code, "ORDER_ALREADY_PAID");
      assert.equal(
        (await db.paymentTransaction.findUniqueOrThrow({
          where: { id: reconciliation.id },
        })).status,
        "RECONCILIATION_REQUIRED",
      );
      assert.equal(
        await db.paymentAllocation.count({
          where: { transactionId: reconciliation.id },
        }),
        0,
      );
      assert.equal(
        (await db.order.findUniqueOrThrow({ where: { id: order.id } })).status,
        "OPEN",
      );
      assert.equal(
        await db.auditLog.count({
          where: {
            action: "PAYMENT_CONFIRMED",
            entityType: "PaymentTransaction",
            entityKey: { path: "$.id", equals: reconciliation.id },
          },
        }),
        0,
      );

      const pending = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: fixture.shift.id,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 5_000,
          status: "PENDING",
          requestKey: "recon-reject-pending-0001",
          requestFingerprint: "b".repeat(64),
          targetOrderId: order.id,
        },
      });
      const pendingResponse = await postReconcile(
        base,
        approverSession.cookie,
        pending.id,
        {
          reconciliationNote: "Pending case",
          allocations: [{ orderId: order.id, amount: 5_000 }],
        },
      );
      assert.equal(pendingResponse.status, 409);
      assert.equal(pendingResponse.body.error.code, "PAYMENT_NOT_RECONCILABLE");
      const succeeded = await db.paymentTransaction.create({
        data: {
          receivedInShiftId: fixture.shift.id,
          kind: "COLLECTION",
          method: "BANK_TRANSFER",
          amount: 5_000,
          status: "SUCCEEDED",
          bankReference: "FT_RECON_SUCCEEDED_001",
        },
      });
      const succeededResponse = await postReconcile(
        base,
        approverSession.cookie,
        succeeded.id,
        {
          reconciliationNote: "Succeeded case",
          allocations: [{ orderId: order.id, amount: 5_000 }],
        },
      );
      assert.equal(succeededResponse.status, 409);
      assert.equal(succeededResponse.body.error.code, "PAYMENT_NOT_RECONCILABLE");

      const noShiftOrder = await seedOrder(db, {
        shiftId: fixture.shift.id,
        totalAmount: 20_000,
      });
      await seedOrderItem(db, {
        orderId: noShiftOrder.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 20_000,
      });
      const noShiftCase = await createReconciliationCase({
        amount: 20_000,
        method: "BANK_TRANSFER",
        receivedInShiftId: null,
        bankReference: "FT_RECON_NOSHIFT_001",
        targetOrderId: noShiftOrder.id,
      });
      await withClosedShift(db, fixture.shift.id, async () => {
        const noShift = await postReconcile(
          base,
          approverSession.cookie,
          noShiftCase.id,
          {
            reconciliationNote: "No open shift",
            allocations: [{ orderId: noShiftOrder.id, amount: 20_000 }],
          },
        );
        assert.equal(noShift.status, 409);
        assert.equal(noShift.body.error.code, "SHIFT_NOT_OPEN");
      });
      assert.equal(
        (await db.paymentTransaction.findUniqueOrThrow({
          where: { id: noShiftCase.id },
        })).status,
        "RECONCILIATION_REQUIRED",
      );
      assert.equal(
        await db.paymentAllocation.count({
          where: { transactionId: noShiftCase.id },
        }),
        0,
      );
      await db.paymentTransaction.deleteMany({
        where: { id: { in: [pending.id, succeeded.id] } },
      });
    },
  );

  await context.test(
    "manual reconciliation settles multiple orders and a room rental without changing rental or preparation state",
    async () => {
      const extraRoom = await seedRoom(db, "RC2", "Reconcile room");
      const rental = await seedRental(db, {
        roomId: extraRoom.id,
        checkedInAt: addHours(POS_NOON, -2),
        checkedOutAt: POS_NOON,
        amount: 30_000,
      });
      const orderA = await seedOrder(db, {
        shiftId: fixture.shift.id,
        roomRentalId: rental.id,
        totalAmount: 50_000,
      });
      await linkRentalToOrder(db, rental.id, orderA.id);
      const itemA = await seedOrderItem(db, {
        orderId: orderA.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 20_000,
      });
      const orderB = await seedOrder(db, {
        shiftId: fixture.shift.id,
        totalAmount: 40_000,
      });
      const itemB = await seedOrderItem(db, {
        orderId: orderB.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 40_000,
      });
      const reconciliation = await createReconciliationCase({
        amount: 90_000,
        method: "BANK_TRANSFER",
        receivedInShiftId: fixture.shift.id,
        bankReference: "FT_RECON_MULTI_001",
      });
      const response = await postReconcile(
        base,
        approverSession.cookie,
        reconciliation.id,
        {
          reconciliationNote: "Split across two orders and a room rental",
          allocations: [
            { orderId: orderA.id, amount: 20_000 },
            { roomRentalId: rental.id, amount: 30_000 },
            { orderId: orderB.id, amount: 40_000 },
          ],
        },
      );
      assert.equal(response.status, 200);
      const result = reconciliationResolutionOutput.parse(response.body);
      assert.deepEqual(result.fullyPaidOrderIds, [orderA.id, orderB.id]);
      assert.equal(result.allocations.length, 3);
      assert.equal(
        (await db.order.findUniqueOrThrow({ where: { id: orderA.id } })).status,
        "PAID",
      );
      assert.equal(
        (await db.order.findUniqueOrThrow({ where: { id: orderB.id } })).status,
        "PAID",
      );
      const storedRental = await db.roomRental.findUniqueOrThrow({
        where: { id: rental.id },
      });
      assert.equal(storedRental.checkedOutAt?.toISOString(), POS_NOON.toISOString());
      assert.equal(storedRental.readyConfirmedAt, null);
      assert.equal(
        (await db.orderItem.findUniqueOrThrow({ where: { id: itemA.id } }))
          .preparedQuantity,
        0,
      );
      assert.equal(
        (await db.orderItem.findUniqueOrThrow({ where: { id: itemB.id } }))
          .preparedQuantity,
        0,
      );
      const audit = await readPaymentConfirmedAudit(reconciliation.id);
      assert.equal(audit.employeeId, approverEmployee.id);
      assert.deepEqual(audit.details, {
        fullyPaidOrderIds: [orderA.id, orderB.id],
        paidItems: [
          { orderItemId: itemA.id, quantity: 1 },
          { orderItemId: itemB.id, quantity: 1 },
        ],
      });
    },
  );

  await context.test(
    "concurrent manual resolutions on one case settle once and the contender fails with 409",
    async () => {
      const { order } = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 50_000,
      });
      const reconciliation = await createReconciliationCase({
        amount: 50_000,
        method: "BANK_TRANSFER",
        receivedInShiftId: fixture.shift.id,
        bankReference: "FT_RECON_RACE_001",
        targetOrderId: order.id,
      });
      const bodyFirst = {
        reconciliationNote: "First resolve",
        allocations: [{ orderId: order.id, amount: 50_000 }],
      };
      const bodySecond = {
        reconciliationNote: "Second resolve",
        allocations: [{ orderId: order.id, amount: 50_000 }],
      };
      let signalFirstLocked!: () => void;
      const firstLocked = new Promise<void>((resolve) => {
        signalFirstLocked = resolve;
      });
      let signalContender!: () => void;
      const contenderDispatched = new Promise<void>((resolve) => {
        signalContender = resolve;
      });
      let releaseGate!: () => void;
      const gate = new Promise<void>((resolve) => {
        releaseGate = resolve;
      });
      let released = false;
      const release = () => {
        if (released) return;
        released = true;
        releaseGate();
      };
      let firstArrived = false;
      const arm = (tx: Transaction): Transaction =>
        new Proxy(tx, {
          get(target, property, receiver) {
            if (property !== "$queryRaw") {
              return Reflect.get(target, property, receiver);
            }
            return async (
              query: TemplateStringsArray | { sql: string; values: unknown[] },
              ...values: unknown[]
            ) => {
              const rendered = "sql" in query ? query.sql : query.join("?");
              const parameters = "sql" in query ? query.values : values;
              const paymentLock =
                /\bFOR\s+UPDATE\b/i.test(rendered) &&
                rendered.includes("payment_transactions") &&
                parameters.includes(reconciliation.id);
              if (!paymentLock) {
                return target.$queryRaw(query as TemplateStringsArray, ...values);
              }
              if (!firstArrived) {
                firstArrived = true;
                const rows = await target.$queryRaw(
                  query as TemplateStringsArray,
                  ...values,
                );
                signalFirstLocked();
                await gate;
                return rows;
              }
              signalContender();
              return target.$queryRaw(query as TemplateStringsArray, ...values);
            };
          },
        });
      let firstRequest: ReturnType<typeof postReconcile> | undefined;
      let secondRequest: ReturnType<typeof postReconcile> | undefined;
      try {
        await withArmedTransactions(arm, async () => {
          firstRequest = postReconcile(
            base,
            approverSession.cookie,
            reconciliation.id,
            bodyFirst,
          );
          await waitForLockPoint(
            firstLocked,
            firstRequest,
            "first reconciliation",
          );
          secondRequest = postReconcile(
            base,
            secondApproverSession.cookie,
            reconciliation.id,
            bodySecond,
          );
          await waitForLockPoint(
            contenderDispatched,
            secondRequest,
            "contender reconciliation",
          );
          release();
        });
        if (firstRequest === undefined || secondRequest === undefined) {
          throw new Error("concurrent reconciliation requests were not started");
        }
        const [first, second] = await Promise.all([firstRequest, secondRequest]);
        assert.equal(first.status, 200);
        assert.equal(second.status, 409);
        assert.equal(second.body.error.code, "PAYMENT_NOT_RECONCILABLE");
        const stored = await db.paymentTransaction.findUniqueOrThrow({
          where: { id: reconciliation.id },
          include: { paymentAllocations: true },
        });
        assert.equal(stored.status, "SUCCEEDED");
        assert.equal(stored.reconciliationNote, "First resolve");
        assert.equal(stored.paymentAllocations.length, 1);
        assert.equal(
          await db.paymentAllocation.count({
            where: { transactionId: reconciliation.id },
          }),
          1,
        );
        assert.equal(
          await db.auditLog.count({
            where: {
              action: "PAYMENT_CONFIRMED",
              entityType: "PaymentTransaction",
              entityKey: { path: "$.id", equals: reconciliation.id },
            },
          }),
          1,
        );
        assert.equal(
          (await db.order.findUniqueOrThrow({ where: { id: order.id } })).status,
          "PAID",
        );
      } finally {
        release();
        const started = [firstRequest, secondRequest].filter(
          (request): request is ReturnType<typeof postReconcile> =>
            request !== undefined,
        );
        await Promise.allSettled(started);
      }
    },
  );

  await context.test(
    "collection-refunds report stays COMPLETE with accurate paidItems across cash, webhook confirmation, and manual reconciliation",
    async () => {
      const from = new Date(Date.now() - 60_000).toISOString();
      const to = new Date(Date.now() + 3_600_000).toISOString();

      const cashOrder = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 2,
        unitPrice: 25_000,
      });
      const cashResponse = await postCash(
        base,
        cashierSession.cookie,
        cashOrder.order.id,
        cashBody(
          50_000,
          50_000,
          [{ orderId: cashOrder.order.id, amount: 50_000 }],
          "report-cash-0001",
        ),
      );
      assert.equal(cashResponse.status, 201);

      const webhookOrder = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 40_000,
      });
      const webhookIntentResponse = await postQrIntent(
        base,
        cashierSession.cookie,
        webhookOrder.order.id,
        { requestKey: "report-webhook-intent-0001" },
      );
      assert.equal(webhookIntentResponse.status, 201);
      const webhookIntent = qrIntentOutput.parse(webhookIntentResponse.body);
      const webhookResponse = await postSignedWebhook(
        base,
        webhookBody({
          referenceCode: "FT_REPORT_WEBHOOK_001",
          transferAmount: 40_000,
          code: null,
          content: webhookIntent.orderCode,
        }),
      );
      assert.equal(webhookResponse.status, 200);

      const manualOrder = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 30_000,
      });
      const manualWebhook = await postSignedWebhook(
        base,
        webhookBody({
          referenceCode: "FT_REPORT_MANUAL_001",
          transferAmount: 30_000,
          code: null,
          content: formatOrderCode(manualOrder.order.id),
        }),
      );
      assert.equal(manualWebhook.status, 200);
      const manualCase = await db.paymentTransaction.findUniqueOrThrow({
        where: { bankReference: "FT_REPORT_MANUAL_001" },
      });
      assert.equal(manualCase.status, "RECONCILIATION_REQUIRED");
      const manualResolved = await postReconcile(
        base,
        approverSession.cookie,
        manualCase.id,
        {
          reconciliationNote: "Manual report settlement",
          allocations: [{ orderId: manualOrder.order.id, amount: 30_000 }],
        },
      );
      assert.equal(manualResolved.status, 200);

      await Promise.all([
        assertOrderReport(
          base,
          approverSession.cookie,
          cashOrder.order.id,
          from,
          to,
          {
            orderId: cashOrder.order.id,
            menuItemId: fixture.menuItem.id,
            method: "CASH",
            collected: "50000",
            totalItems: 1,
            quantity: 2,
            salesValue: "50000",
          },
        ),
        assertOrderReport(
          base,
          approverSession.cookie,
          webhookOrder.order.id,
          from,
          to,
          {
            orderId: webhookOrder.order.id,
            menuItemId: fixture.menuItem.id,
            method: "BANK_TRANSFER",
            collected: "40000",
            totalItems: 1,
            quantity: 1,
            salesValue: "40000",
          },
        ),
        assertOrderReport(
          base,
          approverSession.cookie,
          manualOrder.order.id,
          from,
          to,
          {
            orderId: manualOrder.order.id,
            menuItemId: fixture.menuItem.id,
            method: "BANK_TRANSFER",
            collected: "30000",
            totalItems: 1,
            quantity: 1,
            salesValue: "30000",
          },
        ),
      ]);
    },
  );

  await context.test(
    "manual reconciliation marks an order PAID so explicit table release succeeds afterward without auto-releasing the table",
    async () => {
      const table = await seedDiningTable(db, {
        areaId: fixture.area.id,
        code: "RC3",
      });
      await db.diningTable.update({
        where: { id: table.id },
        data: { occupancy: "OCCUPIED" },
      });
      const order = await seedOrder(db, {
        shiftId: fixture.shift.id,
        diningTableId: table.id,
        totalAmount: 50_000,
      });
      const item = await seedOrderItem(db, {
        orderId: order.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        preparedQuantity: 1,
        unitPrice: 50_000,
      });
      const blocked = await requestJson(
        base,
        "POST",
        `/api/v1/tables/${table.id}/release`,
        cashierSession.cookie,
      );
      assert.equal(blocked.status, 409);
      assert.equal(blocked.body.error.code, "TABLE_HAS_OPEN_ORDER");

      const reconciliation = await createReconciliationCase({
        amount: 50_000,
        method: "BANK_TRANSFER",
        receivedInShiftId: fixture.shift.id,
        bankReference: "FT_RECON_TABLE_001",
        targetOrderId: order.id,
      });
      const resolved = await postReconcile(
        base,
        approverSession.cookie,
        reconciliation.id,
        {
          reconciliationNote: "Table order settled",
          allocations: [{ orderId: order.id, amount: 50_000 }],
        },
      );
      assert.equal(resolved.status, 200);
      assert.equal(
        (await db.order.findUniqueOrThrow({ where: { id: order.id } })).status,
        "PAID",
      );
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: table.id } })).occupancy,
        "OCCUPIED",
      );
      assert.equal(
        (await db.orderItem.findUniqueOrThrow({ where: { id: item.id } })).preparedQuantity,
        1,
      );

      const released = await requestJson(
        base,
        "POST",
        `/api/v1/tables/${table.id}/release`,
        cashierSession.cookie,
      );
      assert.equal(released.status, 204);
      assert.equal(
        (await db.diningTable.findUniqueOrThrow({ where: { id: table.id } })).occupancy,
        "VACANT",
      );
    },
  );

  await context.test(
    "shifts handover preview and close reflect pending QR, reconciliation cases including null shift, and succeeded cash and bank totals",
    async () => {
      const baselineResponse = await requestJson(
        base,
        "GET",
        "/api/v1/shifts/current",
        cashierSession.cookie,
      );
      assert.equal(baselineResponse.status, 200);
      const baseline = currentShiftOutput.parse(baselineResponse.body);

      const pendingOrder = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 40_000,
      });
      const pendingIntentResponse = await postQrIntent(
        base,
        cashierSession.cookie,
        pendingOrder.order.id,
        { requestKey: "shift-pending-qr-0001" },
      );
      assert.equal(pendingIntentResponse.status, 201);
      const pendingIntent = qrIntentOutput.parse(pendingIntentResponse.body);

      const cashOrder = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 25_000,
      });
      const cashResponse = await postCash(
        base,
        cashierSession.cookie,
        cashOrder.order.id,
        cashBody(
          25_000,
          25_000,
          [{ orderId: cashOrder.order.id, amount: 25_000 }],
          "shift-cash-success-0001",
        ),
      );
      assert.equal(cashResponse.status, 201);

      const bankOrder = await seedOrderLine(db, {
        shiftId: fixture.shift.id,
        menuItemId: fixture.menuItem.id,
        quantity: 1,
        unitPrice: 35_000,
      });
      const bankIntentResponse = await postQrIntent(
        base,
        cashierSession.cookie,
        bankOrder.order.id,
        { requestKey: "shift-bank-intent-0001" },
      );
      assert.equal(bankIntentResponse.status, 201);
      const bankIntent = qrIntentOutput.parse(bankIntentResponse.body);
      const bankWebhook = await postSignedWebhook(
        base,
        webhookBody({
          referenceCode: "FT_SHIFT_BANK_OK_001",
          transferAmount: 35_000,
          code: null,
          content: bankIntent.orderCode,
        }),
      );
      assert.equal(bankWebhook.status, 200);

      const cashReconciliation = await createReconciliationCase({
        amount: 15_000,
        method: "CASH",
        receivedInShiftId: fixture.shift.id,
        transferContent: "Cash drawer mismatch",
      });
      const bankReconciliation = await createReconciliationCase({
        amount: 9_000,
        method: "BANK_TRANSFER",
        receivedInShiftId: fixture.shift.id,
        bankReference: "FT_SHIFT_BANK_RECON_001",
        transferContent: "Bank transfer awaiting review",
      });
      const nullShiftReconciliation = await createReconciliationCase({
        amount: 12_000,
        method: "BANK_TRANSFER",
        receivedInShiftId: null,
        bankReference: "FT_SHIFT_NULL_RECON_001",
        transferContent: "Unmatched outside shift",
      });

      const currentResponse = await requestJson(
        base,
        "GET",
        "/api/v1/shifts/current",
        cashierSession.cookie,
      );
      assert.equal(currentResponse.status, 200);
      const current = currentShiftOutput.parse(currentResponse.body);
      assert.equal(current.shift.id, fixture.shift.id);
      assert.deepEqual(current.cash.cashCollections, {
        count: baseline.cash.cashCollections.count + 2,
        total: baseline.cash.cashCollections.total + 40_000,
      });
      assert.deepEqual(current.cash.cashReconciliationRequired, {
        count: baseline.cash.cashReconciliationRequired.count + 1,
        total: baseline.cash.cashReconciliationRequired.total + 15_000,
      });
      assert.deepEqual(current.cash.bankTransferCollections, {
        count: baseline.cash.bankTransferCollections.count + 1,
        total: baseline.cash.bankTransferCollections.total + 35_000,
      });
      assert.equal(current.expectedCash, baseline.expectedCash + 40_000);

      const pendingQr = current.pendingHandover.pendingQrTransactions.find(
        (row) => row.id === pendingIntent.transactionId,
      );
      assert.ok(pendingQr);
      assert.equal(pendingQr.status, "PENDING");
      assert.equal(pendingQr.kind, "COLLECTION");
      assert.equal(pendingQr.method, "BANK_TRANSFER");
      assert.equal(pendingQr.amount, 40_000);
      assert.equal(pendingQr.receivedInShiftId, fixture.shift.id);

      const cashReconciliationRow =
        current.pendingHandover.reconciliationTransactions.find(
          (row) => row.id === cashReconciliation.id,
        );
      assert.ok(cashReconciliationRow);
      assert.equal(cashReconciliationRow.status, "RECONCILIATION_REQUIRED");
      assert.equal(cashReconciliationRow.method, "CASH");
      assert.equal(cashReconciliationRow.amount, 15_000);
      assert.equal(cashReconciliationRow.receivedInShiftId, fixture.shift.id);
      const bankReconciliationRow =
        current.pendingHandover.reconciliationTransactions.find(
          (row) => row.id === bankReconciliation.id,
        );
      assert.ok(bankReconciliationRow);
      assert.equal(bankReconciliationRow.status, "RECONCILIATION_REQUIRED");
      assert.equal(bankReconciliationRow.method, "BANK_TRANSFER");
      assert.equal(bankReconciliationRow.amount, 9_000);
      assert.equal(bankReconciliationRow.receivedInShiftId, fixture.shift.id);
      const nullReconciliationRow =
        current.pendingHandover.reconciliationTransactions.find(
          (row) => row.id === nullShiftReconciliation.id,
        );
      assert.ok(nullReconciliationRow);
      assert.equal(nullReconciliationRow.status, "RECONCILIATION_REQUIRED");
      assert.equal(nullReconciliationRow.method, "BANK_TRANSFER");
      assert.equal(nullReconciliationRow.amount, 12_000);
      assert.equal(nullReconciliationRow.receivedInShiftId, null);

      const previewResponse = await requestJson(
        base,
        "GET",
        "/api/v1/shifts/handover-preview",
        cashierSession.cookie,
      );
      assert.equal(previewResponse.status, 200);
      const preview = handoverPreviewOutput.parse(previewResponse.body);
      assert.deepEqual(preview.pendingHandover, current.pendingHandover);

      const closeResponse = await requestJson(
        base,
        "POST",
        `/api/v1/shifts/${fixture.shift.id}/close`,
        cashierSession.cookie,
        { revision: current.revision, countedCash: current.expectedCash },
      );
      assert.equal(closeResponse.status, 200);
      const closed = shiftCloseOutput.parse(closeResponse.body);
      assert.equal(closed.expectedCash, current.expectedCash);
      assert.equal(closed.countedCash, current.expectedCash);
      assert.equal(closed.difference, 0);
      assert.deepEqual(closed.handover, current.pendingHandover);

      const detailResponse = await requestJson(
        base,
        "GET",
        `/api/v1/shifts/${fixture.shift.id}`,
        approverSession.cookie,
      );
      assert.equal(detailResponse.status, 200);
      const detail = shiftDetailOutput.parse(detailResponse.body);
      assert.equal(detail.expectedCash, current.expectedCash);
      assert.deepEqual(detail.cash.cashCollections, current.cash.cashCollections);
      assert.deepEqual(
        detail.cash.cashReconciliationRequired,
        current.cash.cashReconciliationRequired,
      );
      assert.deepEqual(
        detail.cash.bankTransferCollections,
        current.cash.bankTransferCollections,
      );
      assert.deepEqual(detail.handover, current.pendingHandover);
    },
  );
});
