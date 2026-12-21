import assert from "node:assert/strict";
import test from "node:test";
import { createApp } from "../src/app.ts";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { transaction } from "../src/database/transaction.ts";
import {
  findConfirmedCollectionById,
  listConfirmedCollectionsForOrder,
} from "../src/modules/payments/payments.public.ts";
import { paymentSourcesOutput } from "../src/modules/payments/payments.schema.ts";
import {
  currentShiftOutput,
  handoverPreviewOutput,
} from "../src/modules/shifts/shifts.schema.ts";
import { login, requestJson } from "./support/db-integration.ts";
import { serve } from "./support/http-fixture.ts";
import {
  addHours,
  linkRentalToOrder,
  ORDERS_STAFF_PASSWORD,
  POS_NOON,
  seedCollection,
  seedEventSurcharge,
  seedOrder,
  seedOrderItem,
  seedOrdersBase,
  seedOrderStaff,
  seedRental,
  seedRoom,
} from "./support/orders-fixture.ts";
import { paymentsTestDatabaseUrl } from "./support/payments-test-database.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
process.env.DATABASE_URL = paymentsTestDatabaseUrl(
  process.env.PAYMENTS_TEST_DATABASE_URL,
);

const db = getPrisma();

test("payment migration, null-shift handover, per-source breakdown, and public read seam", async (context) => {
  context.after(disconnectDatabase);
  const base = await serve(createApp(), context);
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
      const breakdown = paymentSourcesOutput.parse(ok.body);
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
});
