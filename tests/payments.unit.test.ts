import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/common/api-error.ts";
import type { Transaction } from "../src/database/transaction.ts";
import { itemContributions } from "../src/modules/collection-refunds/collection-refunds.items.ts";
import { buildPaymentConfirmedAudit } from "../src/modules/payments/payments.audit.ts";
import { acquirePaymentLocks } from "../src/modules/payments/payments.locks.ts";
import type { OrderPaymentSourcesRecord } from "../src/modules/payments/payments.repository.ts";
import { summarizePaymentSources } from "../src/modules/payments/payments.summary.ts";
import {
  assertCashTenderSufficient,
  cashCollectionFingerprint,
} from "../src/modules/payments/payments.service.ts";

const CHECKED_IN = new Date("2026-12-21T02:00:00.000Z");
const CHECKED_OUT = new Date("2026-12-21T04:00:00.000Z");

function buildSampleRecord(): OrderPaymentSourcesRecord {
  return {
    order: {
      id: 12,
      serviceType: "STUDY_ROOM",
      status: "OPEN",
      orderItems: [
        { quantity: 2, cancelledQuantity: 0, unitPrice: 30_000 },
        { quantity: 2, cancelledQuantity: 1, unitPrice: 20_000 },
      ],
      eventSurcharges: [
        { id: 101, checkInId: 501, unitPrice: 25_000, amount: 25_000 },
        { id: 102, checkInId: 502, unitPrice: 15_000, amount: 30_000 },
      ],
      roomRentals: [
        {
          id: 201,
          roomId: 1,
          checkedInAt: CHECKED_IN,
          checkedOutAt: CHECKED_OUT,
          amount: 50_000,
        },
        {
          id: 202,
          roomId: 2,
          checkedInAt: CHECKED_OUT,
          checkedOutAt: null,
          amount: null,
        },
      ],
    },
    allocations: [
      {
        amount: 80_000,
        orderId: 12,
        eventSurchargeId: null,
        roomRentalId: null,
        refundRequests: [{ amount: 20_000 }],
      },
      {
        amount: 10_000,
        orderId: null,
        eventSurchargeId: 101,
        roomRentalId: null,
        refundRequests: [{ amount: 5_000 }],
      },
      {
        amount: 50_000,
        orderId: null,
        eventSurchargeId: null,
        roomRentalId: 201,
        refundRequests: [],
      },
    ],
  };
}

test("summarizePaymentSources separates items, surcharges, and rentals and never re-opens refunded dues", () => {
  const summary = summarizePaymentSources(buildSampleRecord());
  assert.equal(summary.orderId, 12);
  assert.equal(summary.orderCode, "DH012");
  assert.equal(summary.currency, "VND");
  assert.equal(summary.totalAmount, 185_000);
  assert.equal(summary.collectedAmount, 140_000);
  assert.equal(summary.refundedAmount, 25_000);
  assert.equal(summary.dueAmount, 45_000);

  assert.deepEqual(summary.sources.items, {
    source: "ORDER_ITEMS",
    orderId: 12,
    amount: 80_000,
    collectedAmount: 80_000,
    refundedAmount: 20_000,
    dueAmount: 0,
  });
  assert.deepEqual(summary.sources.eventSurcharges, [
    {
      source: "EVENT_SURCHARGE",
      eventSurchargeId: 101,
      checkInId: 501,
      unitPrice: 25_000,
      amount: 25_000,
      collectedAmount: 10_000,
      refundedAmount: 5_000,
      dueAmount: 15_000,
    },
    {
      source: "EVENT_SURCHARGE",
      eventSurchargeId: 102,
      checkInId: 502,
      unitPrice: 15_000,
      amount: 30_000,
      collectedAmount: 0,
      refundedAmount: 0,
      dueAmount: 30_000,
    },
  ]);
  assert.deepEqual(summary.sources.roomRentals, [
    {
      source: "ROOM_RENTAL",
      roomRentalId: 201,
      roomId: 1,
      checkedInAt: CHECKED_IN.toISOString(),
      checkedOutAt: CHECKED_OUT.toISOString(),
      amount: 50_000,
      collectedAmount: 50_000,
      refundedAmount: 0,
      dueAmount: 0,
    },
    {
      source: "ROOM_RENTAL",
      roomRentalId: 202,
      roomId: 2,
      checkedInAt: CHECKED_OUT.toISOString(),
      checkedOutAt: null,
      amount: 0,
      collectedAmount: 0,
      refundedAmount: 0,
      dueAmount: 0,
    },
  ]);
});

test("summarizePaymentSources floors over-collected source due at zero without masking another source's due", () => {
  const record = buildSampleRecord();
  record.allocations = [
    {
      amount: 100_000,
      orderId: 12,
      eventSurchargeId: null,
      roomRentalId: null,
      refundRequests: [],
    },
  ];
  const summary = summarizePaymentSources(record);
  assert.equal(summary.sources.items.dueAmount, 0);
  assert.equal(summary.dueAmount, 105_000);
});

test("buildPaymentConfirmedAudit produces payloads accepted by collection-refunds item evidence parsing", () => {
  const full = buildPaymentConfirmedAudit({
    transactionId: 91,
    employeeId: 4,
    fullyPaidOrderIds: [12, 5, 12],
    paidItems: [
      { orderItemId: 33, quantity: 2 },
      { orderItemId: 11, quantity: 1 },
    ],
  });
  assert.deepEqual(full, {
    action: "PAYMENT_CONFIRMED",
    entityType: "PaymentTransaction",
    entityKey: { id: 91 },
    employeeId: 4,
    details: {
      fullyPaidOrderIds: [5, 12],
      paidItems: [
        { orderItemId: 11, quantity: 1 },
        { orderItemId: 33, quantity: 2 },
      ],
    },
  });

  const parsed = itemContributions([
    {
      action: full.action,
      orderId: null,
      detailsJson: JSON.stringify(full.details),
    },
  ]);
  assert.equal(parsed.missing, false);
  assert.equal(parsed.contributions.length, 2);
  assert.deepEqual([...parsed.contributions[0].orderIds], [5, 12]);
  assert.equal(parsed.contributions[0].returned, false);

  const partial = buildPaymentConfirmedAudit({
    transactionId: 92,
    employeeId: null,
    fullyPaidOrderIds: [],
    paidItems: [],
  });
  const parsedPartial = itemContributions([
    {
      action: partial.action,
      orderId: null,
      detailsJson: JSON.stringify(partial.details),
    },
  ]);
  assert.equal(parsedPartial.missing, false);
  assert.deepEqual(parsedPartial.contributions, []);
});

test("buildPaymentConfirmedAudit rejects duplicate item IDs and invalid identifiers or quantities", () => {
  assert.throws(() =>
    buildPaymentConfirmedAudit({
      transactionId: 0,
      employeeId: 1,
      fullyPaidOrderIds: [],
      paidItems: [],
    }),
  );
  assert.throws(() =>
    buildPaymentConfirmedAudit({
      transactionId: 1,
      employeeId: 1,
      fullyPaidOrderIds: [-3],
      paidItems: [],
    }),
  );
  assert.throws(() =>
    buildPaymentConfirmedAudit({
      transactionId: 1,
      employeeId: 1,
      fullyPaidOrderIds: [1],
      paidItems: [
        { orderItemId: 10, quantity: 1 },
        { orderItemId: 10, quantity: 2 },
      ],
    }),
  );
  assert.throws(() =>
    buildPaymentConfirmedAudit({
      transactionId: 1,
      employeeId: 1,
      fullyPaidOrderIds: [1],
      paidItems: [{ orderItemId: 10, quantity: 0 }],
    }),
  );
});

function createLockProbeTx() {
  const calls: { sql: string; values: unknown[] }[] = [];
  const tx = {
    $queryRaw: (query: TemplateStringsArray | { sql: string; values: unknown[] }, ...args: unknown[]) => {
      const sql = "sql" in query ? query.sql : query.join("?");
      const values = "sql" in query ? query.values : args;
      calls.push({ sql, values });
      if (sql.includes("cashier_shifts")) {
        return Promise.resolve([{ id: 7 }]);
      }
      if (sql.includes("payment_transactions")) {
        return Promise.resolve([
          {
            id: 42n,
            receivedInShiftId: 7n,
            kind: "COLLECTION",
            method: "BANK_TRANSFER",
            amount: 50_000n,
            status: "PENDING",
            targetOrderId: 10n,
          },
        ]);
      }
      if (sql.includes("FROM orders")) {
        return Promise.resolve([
          { id: 3n, status: "OPEN" },
          { id: 10n, status: "OPEN" },
        ]);
      }
      return Promise.resolve([]);
    },
    cashierShift: {
      findUnique: () =>
        Promise.resolve({
          id: 7,
          employeeId: 2,
          previousShiftId: null,
          openedAt: CHECKED_IN,
          closedAt: null,
          openingCashAdjustment: 0,
          countedCash: null,
        }),
    },
  } as unknown as Transaction;
  return { tx, calls };
}

test("acquirePaymentLocks acquires open shift, payment transaction, and ascending batch order locks in order", async () => {
  const { tx, calls } = createLockProbeTx();
  const locked = await acquirePaymentLocks(tx, {
    requireShift: true,
    transactionId: 42,
    orderIds: [10, 3, 10],
  });
  assert.equal(locked.shift?.id, 7);
  assert.equal(locked.transaction?.id, 42);
  assert.equal(locked.transaction?.amount, 50_000);
  assert.deepEqual(locked.orders, [
    { id: 3, status: "OPEN" },
    { id: 10, status: "OPEN" },
  ]);
  assert.equal(calls.length, 3);
  assert.match(calls[0].sql, /cashier_shifts.*LOCK IN SHARE MODE/s);
  assert.match(calls[1].sql, /FROM payment_transactions.*FOR UPDATE/s);
  assert.match(calls[2].sql, /FROM orders.*ORDER BY id ASC FOR UPDATE/s);
  assert.deepEqual(calls[2].values, [3, 10]);

  const noShiftProbe = createLockProbeTx();
  const noShift = await acquirePaymentLocks(noShiftProbe.tx, {
    requireShift: false,
    transactionId: 42,
  });
  assert.equal(noShift.shift, null);
  assert.equal(noShift.transaction?.id, 42);
  assert.deepEqual(noShift.orders, []);
  assert.equal(noShiftProbe.calls.length, 1);
  assert.match(noShiftProbe.calls[0].sql, /FROM payment_transactions.*FOR UPDATE/s);
});

test("cashCollectionFingerprint is canonical across allocation order and includes order and operation scope", () => {
  const baseInput = {
    requestKey: "key-1",
    amount: 50_000,
    cashTendered: 60_000,
    allocations: [
      { orderId: 12, amount: 30_000 },
      { eventSurchargeId: 4, amount: 20_000 },
    ],
  } as const;
  const first = cashCollectionFingerprint(12, baseInput);
  const reordered = cashCollectionFingerprint(12, {
    ...baseInput,
    allocations: [...baseInput.allocations].reverse(),
  });
  const otherKey = cashCollectionFingerprint(12, {
    ...baseInput,
    requestKey: "key-2",
  });
  const otherOrder = cashCollectionFingerprint(13, baseInput);
  const otherTender = cashCollectionFingerprint(12, {
    ...baseInput,
    cashTendered: 70_000,
  });
  assert.equal(first, reordered);
  assert.equal(first, otherKey);
  assert.equal(first.length, 64);
  assert.notEqual(first, otherOrder);
  assert.notEqual(first, otherTender);
});

test("assertCashTenderSufficient rejects under-tender with CASH_INSUFFICIENT and accepts exact or over tender", () => {
  assert.throws(
    () => assertCashTenderSufficient({ amount: 50_000, cashTendered: 49_999 }),
    (error: unknown) =>
      error instanceof ApiError &&
      error.status === 400 &&
      error.code === "CASH_INSUFFICIENT",
  );
  assert.doesNotThrow(() =>
    assertCashTenderSufficient({ amount: 50_000, cashTendered: 50_000 }),
  );
  assert.doesNotThrow(() =>
    assertCashTenderSufficient({ amount: 50_000, cashTendered: 100_000 }),
  );
});
