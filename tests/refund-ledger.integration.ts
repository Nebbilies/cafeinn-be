import assert from "node:assert/strict";
import test from "node:test";
import { disconnectDatabase, getPrisma } from "../src/database/prisma.ts";
import { transaction, type Transaction } from "../src/database/transaction.ts";
import { Prisma } from "../src/generated/prisma/client.ts";
import { ApiError } from "../src/common/api-error.ts";
import {
  createRefundTransactionForRequest,
  finalizePendingBankRefundTransaction,
  getAllocationRefundBalance,
  lockAllocationForRefund,
} from "../src/modules/payments/payments.public.ts";
import { findPendingHandover } from "../src/modules/shifts/shifts.handover.repository.ts";
import { readShiftCash } from "../src/modules/shifts/shifts.expected-cash.ts";
import {
  isRowLockOn,
  waitForLockPoint,
  withArmedTransactions,
} from "./support/db-integration.ts";
import {
  addHours,
  linkRentalToOrder,
  POS_NOON,
  seedCollection,
  seedEventSurcharge,
  seedOrder,
  seedOrderLine,
  seedOrdersBase,
  seedRental,
  withClosedShift,
} from "./support/orders-fixture.ts";
import { paymentsTestDatabaseUrl } from "./support/payments-test-database.ts";

// Explicit runner only; never executed by the ordinary offline *.test.ts suite.
process.env.DATABASE_URL = paymentsTestDatabaseUrl(
  process.env.PAYMENTS_TEST_DATABASE_URL,
);

const db = getPrisma();

async function resetDb() {
  const tables = [
    "charge_adjustment_requests",
    "refund_requests",
    "item_cancellation_requests",
    "receipts",
    "payment_allocations",
    "payment_transactions",
    "order_idempotency_keys",
    "order_items",
    "event_surcharges",
    "event_check_ins",
    "event_attendances",
    "event_bookings",
    "special_events",
    "programs",
    "orders",
    "room_rentals",
    "room_bookings",
    "study_rooms",
    "dining_tables",
    "service_areas",
    "menu_items",
    "menu_categories",
    "shift_cash_movements",
    "cashier_shifts",
    "audit_logs",
    "auth_sessions",
    "employee_roles",
    "employees",
  ];
  await transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 0");
    try {
      for (const table of tables) {
        await tx.$executeRawUnsafe(`DELETE FROM \`${table}\``); // NOSONAR -- sequential cleanup inside one connection.
      }
    } finally {
      await tx.$executeRawUnsafe("SET FOREIGN_KEY_CHECKS = 1");
    }
  });
}

function createGate() {
  let resolve!: () => void;
  const promise = new Promise<void>((res) => {
    resolve = res;
  });
  return { promise, open: resolve };
}

function isUniqueError(error: unknown): boolean {
  return (
    error instanceof Prisma.PrismaClientKnownRequestError &&
    error.code === "P2002"
  );
}

function isCheckOrConstraintError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  const message = error.message.toLowerCase();
  return (
    message.includes("constraint") ||
    message.includes("check") ||
    message.includes("chk_") ||
    message.includes("4025") ||
    message.includes("3819")
  );
}

async function seedCashCollection(input: {
  shiftId: number;
  orderId: number;
  amount: number;
  allocations: Prisma.PaymentAllocationUncheckedCreateWithoutTransactionInput[];
}) {
  return db.paymentTransaction.create({
    data: {
      receivedInShiftId: input.shiftId,
      kind: "COLLECTION",
      method: "CASH",
      amount: input.amount,
      cashTendered: input.amount,
      status: "SUCCEEDED",
      targetOrderId: input.orderId,
      paymentAllocations: { create: input.allocations },
    },
    include: { paymentAllocations: true },
  });
}

async function seedRefundRequest(input: {
  allocationId: number;
  amount: number;
  status: "PENDING_APPROVAL" | "APPROVED" | "REJECTED" | "COMPLETED" | "FAILED";
  reason?: string;
  requestedById?: number;
  reviewerId?: number;
}) {
  const decided =
    input.status === "APPROVED" ||
    input.status === "REJECTED" ||
    input.status === "COMPLETED";
  let reviewerId: number | null = null;
  if (decided && input.reviewerId !== undefined) {
    reviewerId = input.reviewerId;
  }
  return db.refundRequest.create({
    data: {
      allocationId: input.allocationId,
      amount: input.amount,
      reason: input.reason ?? "Test refund request",
      status: input.status,
      requestedById: input.requestedById ?? null,
      reviewerId,
      approvalBasis: decided ? "Verified by supervisor" : null,
      approvedAt: decided ? POS_NOON : null,
    },
  });
}

test.beforeEach(resetDb);
test.after(async () => {
  await disconnectDatabase();
});

test("migration extends item_cancellation_requests and refund_requests with attribution, binary idempotency keys, and returned_items JSON", async () => {
  const base = await seedOrdersBase(db);
  const { order, line } = await seedOrderLine(db, {
    shiftId: base.shift.id,
    menuItemId: base.menuItem.id,
    quantity: 3,
    unitPrice: 25_000,
  });

  // Legacy cancellation row with nullable attribution and idempotency fields.
  const legacyCancel = await db.itemCancellationRequest.create({
    data: {
      orderItemId: line.id,
      quantity: 1,
      reason: "Legacy cancellation",
    },
  });
  assert.equal(legacyCancel.employeeId, null);
  assert.equal(legacyCancel.requestKey, null);
  assert.equal(legacyCancel.requestFingerprint, null);

  // Attributed cancellation with binary-collated unique request_key.
  const attributedCancel = await db.itemCancellationRequest.create({
    data: {
      orderItemId: line.id,
      employeeId: base.employee.id,
      quantity: 1,
      reason: "Customer changed mind",
      requestKey: "CANCEL-Key",
      requestFingerprint: "a".repeat(64),
    },
  });
  assert.equal(attributedCancel.employeeId, base.employee.id);

  // Case-distinct key succeeds under utf8mb4_bin.
  const caseDistinctCancel = await db.itemCancellationRequest.create({
    data: {
      orderItemId: line.id,
      employeeId: base.employee.id,
      quantity: 1,
      reason: "Second item cancel",
      requestKey: "cancel-key",
      requestFingerprint: "b".repeat(64),
    },
  });
  assert.equal(caseDistinctCancel.requestKey, "cancel-key");

  await assert.rejects(
    db.itemCancellationRequest.create({
      data: {
        orderItemId: line.id,
        quantity: 1,
        reason: "Duplicate key",
        requestKey: "CANCEL-Key",
      },
    }),
    isUniqueError,
  );

  const collection = await seedCollection(db, {
    shiftId: base.shift.id,
    amount: 75_000,
    allocations: [{ orderId: order.id, amount: 75_000 }],
  });
  const allocation = collection.paymentAllocations[0];
  assert.ok(allocation);

  // Legacy refund request with nullable attribution, idempotency, and returnedItems.
  const legacyRefund = await db.refundRequest.create({
    data: {
      allocationId: allocation.id,
      amount: 10_000,
      reason: "Legacy refund",
      status: "REJECTED",
    },
  });
  assert.equal(legacyRefund.requestedById, null);
  assert.equal(legacyRefund.requestKey, null);
  assert.equal(legacyRefund.requestFingerprint, null);
  assert.equal(legacyRefund.returnedItems, null);

  // New refund request persisting returned_items JSON and binary request_key.
  const returnedItems = [{ orderItemId: line.id, quantity: 2 }];
  const newRefund = await db.refundRequest.create({
    data: {
      allocationId: allocation.id,
      amount: 25_000,
      reason: "Returned drinks",
      status: "PENDING_APPROVAL",
      requestedById: base.employee.id,
      requestKey: "REFUND-Key",
      requestFingerprint: "c".repeat(64),
      returnedItems,
    },
  });
  assert.deepEqual(newRefund.returnedItems, returnedItems);

  const caseDistinctRefund = await db.refundRequest.create({
    data: {
      allocationId: allocation.id,
      amount: 5_000,
      reason: "Case distinct key",
      status: "REJECTED",
      requestKey: "refund-key",
    },
  });
  assert.equal(caseDistinctRefund.requestKey, "refund-key");

  await assert.rejects(
    db.refundRequest.create({
      data: {
        allocationId: allocation.id,
        amount: 5_000,
        reason: "Duplicate refund key",
        status: "REJECTED",
        requestKey: "REFUND-Key",
      },
    }),
    isUniqueError,
  );
});

test("charge_adjustment_requests enforces single-source, positive reduction, non-blank reason, review completeness, unique request_key, and zero waivers", async () => {
  const base = await seedOrdersBase(db);
  const order = await seedOrder(db, { shiftId: base.shift.id, totalAmount: 80_000 });
  const surcharge = await seedEventSurcharge(db, {
    areaId: base.area.id,
    orderId: order.id,
    amount: 30_000,
  });
  const rental = await seedRental(db, {
    roomId: base.room.id,
    checkedInAt: POS_NOON,
    checkedOutAt: addHours(POS_NOON, 1),
    amount: 50_000,
    roomChargeOrderId: order.id,
  });

  // Valid surcharge adjustment.
  const surchargeAdj = await db.chargeAdjustmentRequest.create({
    data: {
      eventSurchargeId: surcharge.id,
      reductionAmount: 30_000,
      reason: "Full guest waiver",
      status: "PENDING_APPROVAL",
      requestedById: base.employee.id,
      requestKey: "ADJ-Key",
      requestFingerprint: "d".repeat(64),
    },
  });
  assert.equal(surchargeAdj.roomRentalId, null);

  // Valid room rental adjustment with case-distinct key and complete review metadata.
  const rentalAdj = await db.chargeAdjustmentRequest.create({
    data: {
      roomRentalId: rental.id,
      reductionAmount: 20_000,
      reason: "AC outage discount",
      status: "APPROVED",
      requestedById: base.employee.id,
      reviewerId: base.employee.id,
      approvalBasis: "Manager confirmed outage",
      reviewedAt: addHours(POS_NOON, 1),
      requestKey: "adj-key",
    },
  });
  assert.equal(rentalAdj.eventSurchargeId, null);

  // Duplicate request_key rejected.
  await assert.rejects(
    db.chargeAdjustmentRequest.create({
      data: {
        eventSurchargeId: surcharge.id,
        reductionAmount: 1_000,
        reason: "Duplicate key",
        status: "PENDING_APPROVAL",
        requestedById: base.employee.id,
        requestKey: "ADJ-Key",
      },
    }),
    isUniqueError,
  );

  // Both sources NULL rejected.
  await assert.rejects(
    db.$executeRaw`
      INSERT INTO charge_adjustment_requests
        (event_surcharge_id, room_rental_id, reduction_amount, reason, status, requested_by_id)
      VALUES (NULL, NULL, 5000, 'Missing source', 'PENDING_APPROVAL', ${base.employee.id})`,
    isCheckOrConstraintError,
  );

  // Both sources non-NULL rejected.
  await assert.rejects(
    db.$executeRaw`
      INSERT INTO charge_adjustment_requests
        (event_surcharge_id, room_rental_id, reduction_amount, reason, status, requested_by_id)
      VALUES (${surcharge.id}, ${rental.id}, 5000, 'Two sources', 'PENDING_APPROVAL', ${base.employee.id})`,
    isCheckOrConstraintError,
  );

  // Zero reduction rejected.
  await assert.rejects(
    db.$executeRaw`
      INSERT INTO charge_adjustment_requests
        (event_surcharge_id, room_rental_id, reduction_amount, reason, status, requested_by_id)
      VALUES (${surcharge.id}, NULL, 0, 'Zero reduction', 'PENDING_APPROVAL', ${base.employee.id})`,
    isCheckOrConstraintError,
  );

  // Blank / whitespace reason rejected.
  await assert.rejects(
    db.$executeRaw`
      INSERT INTO charge_adjustment_requests
        (event_surcharge_id, room_rental_id, reduction_amount, reason, status, requested_by_id)
      VALUES (${surcharge.id}, NULL, 5000, '   ', 'PENDING_APPROVAL', ${base.employee.id})`,
    isCheckOrConstraintError,
  );

  // Decided row missing review metadata rejected.
  await assert.rejects(
    db.$executeRaw`
      INSERT INTO charge_adjustment_requests
        (event_surcharge_id, room_rental_id, reduction_amount, reason, status, requested_by_id)
      VALUES (${surcharge.id}, NULL, 5000, 'Missing review', 'APPROVED', ${base.employee.id})`,
    isCheckOrConstraintError,
  );

  // Full waiver amount = 0 is valid on both event_surcharges and room_rentals.
  const waivedSurcharge = await db.eventSurcharge.update({
    where: { id: surcharge.id },
    data: { amount: 0 },
  });
  const waivedRental = await db.roomRental.update({
    where: { id: rental.id },
    data: { amount: 0 },
  });
  assert.equal(waivedSurcharge.amount, 0);
  assert.equal(waivedRental.amount, 0);
});

test("refundable balance sums completed and reserving statuses against SUCCEEDED COLLECTION only", async () => {
  const base = await seedOrdersBase(db);
  const order = await seedOrder(db, { shiftId: base.shift.id, totalAmount: 180_000 });
  const surcharge = await seedEventSurcharge(db, {
    areaId: base.area.id,
    orderId: order.id,
    amount: 30_000,
  });
  const rental = await seedRental(db, {
    roomId: base.room.id,
    checkedInAt: POS_NOON,
    checkedOutAt: addHours(POS_NOON, 1),
    amount: 50_000,
    roomChargeOrderId: order.id,
  });
  await linkRentalToOrder(db, rental.id, order.id);

  const succeeded = await seedCollection(db, {
    shiftId: base.shift.id,
    amount: 180_000,
    allocations: [
      { orderId: order.id, amount: 100_000 },
      { eventSurchargeId: surcharge.id, amount: 30_000 },
      { roomRentalId: rental.id, amount: 50_000 },
    ],
  });
  const itemAlloc = succeeded.paymentAllocations.find((a) => a.orderId === order.id);
  const surchargeAlloc = succeeded.paymentAllocations.find(
    (a) => a.eventSurchargeId === surcharge.id,
  );
  const rentalAlloc = succeeded.paymentAllocations.find(
    (a) => a.roomRentalId === rental.id,
  );
  assert.ok(itemAlloc && surchargeAlloc && rentalAlloc);

  await seedRefundRequest({
    allocationId: itemAlloc.id,
    amount: 20_000,
    status: "COMPLETED",
    reviewerId: base.employee.id,
  });
  await seedRefundRequest({
    allocationId: itemAlloc.id,
    amount: 15_000,
    status: "PENDING_APPROVAL",
  });
  await seedRefundRequest({
    allocationId: itemAlloc.id,
    amount: 10_000,
    status: "APPROVED",
    reviewerId: base.employee.id,
  });
  await seedRefundRequest({
    allocationId: itemAlloc.id,
    amount: 5_000,
    status: "FAILED",
  });
  await seedRefundRequest({
    allocationId: itemAlloc.id,
    amount: 30_000,
    status: "REJECTED",
    reviewerId: base.employee.id,
  });

  const pending = await seedCollection(db, {
    shiftId: base.shift.id,
    amount: 20_000,
    status: "PENDING",
    allocations: [{ orderId: order.id, amount: 20_000 }],
  });
  const pendingAlloc = pending.paymentAllocations[0];
  assert.ok(pendingAlloc);

  const refundKindTx = await db.paymentTransaction.create({
    data: {
      receivedInShiftId: base.shift.id,
      kind: "REFUND",
      method: "BANK_TRANSFER",
      amount: 10_000,
      status: "SUCCEEDED",
      cashTendered: null,
      paymentAllocations: { create: [{ orderId: order.id, amount: 10_000 }] },
    },
    include: { paymentAllocations: true },
  });
  const refundKindAlloc = refundKindTx.paymentAllocations[0];
  assert.ok(refundKindAlloc);

  await transaction(async (tx) => {
    const itemBalance = await getAllocationRefundBalance(tx, itemAlloc.id);
    assert.deepEqual(itemBalance, {
      allocationId: itemAlloc.id,
      transactionId: succeeded.id,
      transactionKind: "COLLECTION",
      transactionStatus: "SUCCEEDED",
      paymentMethod: "BANK_TRANSFER",
      transactionAmount: 180_000,
      originalOrderId: order.id,
      sourceKind: "ORDER_ITEMS",
      orderId: order.id,
      eventSurchargeId: null,
      roomRentalId: null,
      allocationAmount: 100_000,
      completedRefundAmount: 20_000,
      reservedRefundAmount: 30_000,
      refundableAmount: 50_000,
      isRefundableCollection: true,
    });

    const surchargeBalance = await getAllocationRefundBalance(tx, surchargeAlloc.id);
    assert.equal(surchargeBalance?.sourceKind, "EVENT_SURCHARGE");
    assert.equal(surchargeBalance?.originalOrderId, order.id);
    assert.equal(surchargeBalance?.refundableAmount, 30_000);

    const rentalBalance = await getAllocationRefundBalance(tx, rentalAlloc.id);
    assert.equal(rentalBalance?.sourceKind, "ROOM_RENTAL");
    assert.equal(rentalBalance?.originalOrderId, order.id);
    assert.equal(rentalBalance?.refundableAmount, 50_000);

    const pendingBalance = await getAllocationRefundBalance(tx, pendingAlloc.id);
    assert.equal(pendingBalance?.isRefundableCollection, false);
    assert.equal(pendingBalance?.refundableAmount, 0);

    const refundKindBalance = await getAllocationRefundBalance(tx, refundKindAlloc.id);
    assert.equal(refundKindBalance?.isRefundableCollection, false);
    assert.equal(refundKindBalance?.refundableAmount, 0);

    // Existing shift handover and cash queries remain unaffected.
    const handover = await findPendingHandover(tx);
    assert.equal(handover.refundRequests.length, 3);
    const cash = await readShiftCash(tx, base.shift);
    assert.equal(cash.cashRefunds.total, 0);
  });
});

test("createRefundTransactionForRequest creates at most one REFUND transaction in original method with null cashTendered", async () => {
  const base = await seedOrdersBase(db);
  const { order } = await seedOrderLine(db, {
    shiftId: base.shift.id,
    menuItemId: base.menuItem.id,
    quantity: 4,
    unitPrice: 25_000,
  });

  const cashCollection = await seedCashCollection({
    shiftId: base.shift.id,
    orderId: order.id,
    amount: 50_000,
    allocations: [{ orderId: order.id, amount: 50_000 }],
  });
  const cashAlloc = cashCollection.paymentAllocations[0];
  assert.ok(cashAlloc);

  const pendingReq = await seedRefundRequest({
    allocationId: cashAlloc.id,
    amount: 10_000,
    status: "PENDING_APPROVAL",
  });
  await assert.rejects(
    transaction((tx) =>
      createRefundTransactionForRequest(tx, { refundRequestId: pendingReq.id }),
    ),
    (err: unknown) => err instanceof ApiError && err.code === "REFUND_NOT_APPROVED",
  );

  const approvedCashReq = await seedRefundRequest({
    allocationId: cashAlloc.id,
    amount: 20_000,
    status: "APPROVED",
    reviewerId: base.employee.id,
  });

  await withClosedShift(db, base.shift.id, async () => {
    await assert.rejects(
      transaction((tx) =>
        createRefundTransactionForRequest(tx, {
          refundRequestId: approvedCashReq.id,
        }),
      ),
      (err: unknown) => err instanceof ApiError && err.code === "SHIFT_NOT_OPEN",
    );
  });

  const first = await transaction((tx) =>
    createRefundTransactionForRequest(tx, {
      refundRequestId: approvedCashReq.id,
      requestKey: "exec-cash-1",
      requestFingerprint: "e".repeat(64),
    }),
  );
  assert.equal(first.created, true);
  assert.equal(first.transaction.kind, "REFUND");
  assert.equal(first.transaction.method, "CASH");
  assert.equal(first.transaction.status, "SUCCEEDED");
  assert.equal(first.transaction.cashTendered, null);
  assert.equal(first.transaction.receivedInShiftId, base.shift.id);
  assert.equal(first.transaction.targetOrderId, order.id);

  // Replay returns the same transaction and does not insert a second row.
  const replay = await transaction((tx) =>
    createRefundTransactionForRequest(tx, {
      refundRequestId: approvedCashReq.id,
    }),
  );
  assert.equal(replay.created, false);
  assert.equal(replay.transaction.id, first.transaction.id);

  const bankCollection = await seedCollection(db, {
    shiftId: base.shift.id,
    amount: 50_000,
    allocations: [{ orderId: order.id, amount: 50_000 }],
  });
  const bankAlloc = bankCollection.paymentAllocations[0];
  assert.ok(bankAlloc);
  const approvedBankReq = await seedRefundRequest({
    allocationId: bankAlloc.id,
    amount: 25_000,
    status: "APPROVED",
    reviewerId: base.employee.id,
  });
  const bankResult = await transaction((tx) =>
    createRefundTransactionForRequest(tx, {
      refundRequestId: approvedBankReq.id,
      transferContent: "REFUND ORDER",
    }),
  );
  assert.equal(bankResult.created, true);
  assert.equal(bankResult.transaction.kind, "REFUND");
  assert.equal(bankResult.transaction.method, "BANK_TRANSFER");
  assert.equal(bankResult.transaction.status, "PENDING");
  assert.equal(bankResult.transaction.cashTendered, null);

  // Cash shift totals reflect succeeded cash refund immediately.
  const cashTotals = await transaction((tx) => readShiftCash(tx, base.shift));
  assert.equal(cashTotals.cashRefunds.total, 20_000);
});

test("finalizePendingBankRefundTransaction transitions PENDING to SUCCEEDED or RETURNED with unique binary bank_reference", async () => {
  const base = await seedOrdersBase(db);
  const order = await seedOrder(db, { shiftId: base.shift.id, totalAmount: 100_000 });
  const bankCollection = await seedCollection(db, {
    shiftId: base.shift.id,
    amount: 100_000,
    allocations: [{ orderId: order.id, amount: 100_000 }],
  });
  const bankAlloc = bankCollection.paymentAllocations[0];
  assert.ok(bankAlloc);

  await db.paymentTransaction.update({
    where: { id: bankCollection.id },
    data: { bankReference: "EXISTING-REF" },
  });

  const req1 = await seedRefundRequest({
    allocationId: bankAlloc.id,
    amount: 30_000,
    status: "APPROVED",
    reviewerId: base.employee.id,
  });
  const req2 = await seedRefundRequest({
    allocationId: bankAlloc.id,
    amount: 20_000,
    status: "APPROVED",
    reviewerId: base.employee.id,
  });
  const tx1 = (
    await transaction((tx) =>
      createRefundTransactionForRequest(tx, { refundRequestId: req1.id }),
    )
  ).transaction;
  const tx2 = (
    await transaction((tx) =>
      createRefundTransactionForRequest(tx, { refundRequestId: req2.id }),
    )
  ).transaction;

  // Duplicate bankReference rejected.
  await assert.rejects(
    transaction((tx) =>
      finalizePendingBankRefundTransaction(tx, {
        transactionId: tx1.id,
        outcome: "SUCCEEDED",
        bankReference: "EXISTING-REF",
      }),
    ),
    (err: unknown) => err instanceof ApiError && err.code === "DUPLICATE_IDENTIFIER",
  );

  // Blank bankReference rejected.
  await assert.rejects(
    transaction((tx) =>
      finalizePendingBankRefundTransaction(tx, {
        transactionId: tx1.id,
        outcome: "SUCCEEDED",
        bankReference: "   ",
      }),
    ),
    (err: unknown) => err instanceof ApiError && err.code === "INVALID_INPUT",
  );

  // Case-distinct reference succeeds under utf8mb4_bin.
  const finalized = await transaction((tx) =>
    finalizePendingBankRefundTransaction(tx, {
      transactionId: tx1.id,
      outcome: "SUCCEEDED",
      bankReference: "existing-ref",
      reconciliationNote: "Bank confirmed payout",
    }),
  );
  assert.equal(finalized.finalized, true);
  assert.equal(finalized.transaction.status, "SUCCEEDED");
  assert.equal(finalized.transaction.bankReference, "existing-ref");

  // Idempotent replay.
  const replay = await transaction((tx) =>
    finalizePendingBankRefundTransaction(tx, {
      transactionId: tx1.id,
      outcome: "SUCCEEDED",
      bankReference: "existing-ref",
    }),
  );
  assert.equal(replay.finalized, false);

  // Replay with conflicting reference fails.
  await assert.rejects(
    transaction((tx) =>
      finalizePendingBankRefundTransaction(tx, {
        transactionId: tx1.id,
        outcome: "SUCCEEDED",
        bankReference: "OTHER-REF",
      }),
    ),
    (err: unknown) => err instanceof ApiError && err.code === "PAYMENT_NOT_RECONCILABLE",
  );

  // Cannot flip SUCCEEDED to RETURNED.
  await assert.rejects(
    transaction((tx) =>
      finalizePendingBankRefundTransaction(tx, {
        transactionId: tx1.id,
        outcome: "RETURNED",
      }),
    ),
    (err: unknown) => err instanceof ApiError && err.code === "PAYMENT_NOT_RECONCILABLE",
  );

  // RETURNED transition succeeds on pending refund and rejects duplicate reference.
  await assert.rejects(
    transaction((tx) =>
      finalizePendingBankRefundTransaction(tx, {
        transactionId: tx2.id,
        outcome: "RETURNED",
        bankReference: "existing-ref",
      }),
    ),
    (err: unknown) => err instanceof ApiError && err.code === "DUPLICATE_IDENTIFIER",
  );

  const returned = await transaction((tx) =>
    finalizePendingBankRefundTransaction(tx, {
      transactionId: tx2.id,
      outcome: "RETURNED",
      bankReference: "RET-REF-2",
      reconciliationNote: "Beneficiary account closed",
    }),
  );
  assert.equal(returned.finalized, true);
  assert.equal(returned.transaction.status, "RETURNED");
  assert.equal(returned.transaction.bankReference, "RET-REF-2");
});

test("lockAllocationForRefund serializes concurrent refund reservations against the same allocation", async () => {
  const base = await seedOrdersBase(db);
  const order = await seedOrder(db, { shiftId: base.shift.id, totalAmount: 100_000 });
  const collection = await seedCollection(db, {
    shiftId: base.shift.id,
    amount: 100_000,
    allocations: [{ orderId: order.id, amount: 100_000 }],
  });
  const alloc = collection.paymentAllocations[0];
  assert.ok(alloc);

  const firstLocked = createGate();
  const releaseFirst = createGate();
  const secondAtLock = createGate();
  let txLockProbeHits = 0;
  let sawAllocationLock = false;

  const arm = (tx: Transaction): Transaction =>
    new Proxy(tx, {
      get(target, prop, receiver) {
        if (prop === "$queryRaw") {
          return async (strings: TemplateStringsArray, ...values: unknown[]) => {
            if (Array.isArray(strings)) {
              if (
                isRowLockOn(
                  strings,
                  values,
                  "payment_transactions",
                  collection.id,
                )
              ) {
                txLockProbeHits += 1;
                if (txLockProbeHits === 2) secondAtLock.open();
              }
              if (isRowLockOn(strings, values, "payment_allocations", alloc.id)) {
                sawAllocationLock = true;
              }
            }
            return target.$queryRaw(strings, ...values);
          };
        }
        return Reflect.get(target, prop, receiver);
      },
    });

  let firstWorker: Promise<"reserved" | "rejected"> | undefined;
  let secondWorker: Promise<"reserved" | "rejected"> | undefined;
  try {
    await withArmedTransactions(arm, async () => {
      firstWorker = transaction(async (tx) => {
        const locked = await lockAllocationForRefund(tx, {
          allocationId: alloc.id,
        });
        assert.equal(locked?.balance.refundableAmount, 100_000);
        firstLocked.open();
        await releaseFirst.promise;
        await tx.refundRequest.create({
          data: {
            allocationId: alloc.id,
            amount: 60_000,
            reason: "Concurrent refund A",
            status: "PENDING_APPROVAL",
          },
        });
        return "reserved" as const;
      });
      await waitForLockPoint(firstLocked.promise, firstWorker, "worker A");

      secondWorker = transaction(async (tx) => {
        const locked = await lockAllocationForRefund(tx, {
          allocationId: alloc.id,
        });
        assert.ok(locked);
        if (locked.balance.refundableAmount < 60_000) {
          return "rejected" as const;
        }
        await tx.refundRequest.create({
          data: {
            allocationId: alloc.id,
            amount: 60_000,
            reason: "Concurrent refund B",
            status: "PENDING_APPROVAL",
          },
        });
        return "reserved" as const;
      });
      await waitForLockPoint(secondAtLock.promise, secondWorker, "worker B");
      releaseFirst.open();

      const outcomes = await Promise.all([firstWorker, secondWorker]);
      assert.deepEqual(outcomes, ["reserved", "rejected"]);
    });
  } finally {
    releaseFirst.open();
    await Promise.allSettled([firstWorker, secondWorker]);
  }

  assert.equal(sawAllocationLock, true);
  const rows = await db.refundRequest.findMany({
    where: { allocationId: alloc.id },
  });
  assert.equal(rows.length, 1);
  assert.equal(rows[0]?.amount, 60_000);
});

test("concurrent createRefundTransactionForRequest calls create exactly one REFUND transaction", async () => {
  const base = await seedOrdersBase(db);
  const order = await seedOrder(db, { shiftId: base.shift.id, totalAmount: 50_000 });
  const collection = await seedCashCollection({
    shiftId: base.shift.id,
    orderId: order.id,
    amount: 50_000,
    allocations: [{ orderId: order.id, amount: 50_000 }],
  });
  const alloc = collection.paymentAllocations[0];
  assert.ok(alloc);
  const req = await seedRefundRequest({
    allocationId: alloc.id,
    amount: 25_000,
    status: "APPROVED",
    reviewerId: base.employee.id,
  });

  const [a, b] = await Promise.all([
    transaction((tx) =>
      createRefundTransactionForRequest(tx, { refundRequestId: req.id }),
    ),
    transaction((tx) =>
      createRefundTransactionForRequest(tx, { refundRequestId: req.id }),
    ),
  ]);

  assert.equal(a.transaction.id, b.transaction.id);
  assert.equal([a.created, b.created].filter(Boolean).length, 1);
  const refundTxCount = await db.paymentTransaction.count({
    where: { kind: "REFUND" },
  });
  assert.equal(refundTxCount, 1);
});
