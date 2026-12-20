import assert from "node:assert/strict";
import test from "node:test";
import { formatOrderCode } from "../src/common/utils/order-code.ts";
import { summarizeOrderAmounts } from "../src/modules/orders/orders.summary.ts";

test("order codes use the DH prefix and at least three zero-padded digits", () => {
  assert.equal(formatOrderCode(7), "DH007");
  assert.equal(formatOrderCode(1_234), "DH1234");
});

test("order summaries separate collections, refunds, and the balance due", () => {
  const summary = summarizeOrderAmounts({
    orderItems: [
      { quantity: 3, cancelledQuantity: 1, unitPrice: 25_000 },
      { quantity: 2, cancelledQuantity: 0, unitPrice: 10_000 },
    ],
    eventSurcharges: [{ amount: 20_000 }],
    roomRentals: [{ amount: 60_000 }, { amount: null }],
    paymentAllocations: [
      { amount: 100_000, refundRequests: [{ amount: 30_000 }] },
      { amount: 20_000, refundRequests: [] },
    ],
  });
  assert.deepEqual(summary, {
    itemsAmount: 70_000,
    surchargeAmount: 20_000,
    roomCharge: 60_000,
    totalAmount: 150_000,
    paidAmount: 120_000,
    refundedAmount: 30_000,
    dueAmount: 30_000,
  });
});

test("a refunded collection still settles the order", () => {
  const summary = summarizeOrderAmounts({
    orderItems: [{ quantity: 1, cancelledQuantity: 0, unitPrice: 10_000 }],
    eventSurcharges: [],
    roomRentals: [],
    paymentAllocations: [{ amount: 10_000, refundRequests: [{ amount: 5_000 }] }],
  });
  assert.equal(summary.paidAmount, 10_000);
  assert.equal(summary.refundedAmount, 5_000);
  assert.equal(summary.dueAmount, 0);
});
