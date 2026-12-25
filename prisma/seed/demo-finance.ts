import type { DemoData } from "./data-types.ts";
import type { DemoCalendar, DemoMode } from "./demo-calendar.ts";

export function addDemoShifts(data: DemoData, calendar: DemoCalendar) {
  const { at, meta } = calendar;
  for (let day = -29; day < 0; day++) {
    for (let half = 0; half < 2; half++) {
      appendHistoricalShift(data, calendar, day, half);
    }
  }
  data.cashierShift.push({
    id: 59,
    employeeId: 9,
    previousShiftId: 58,
    openedAt: at(0, 7),
    closedAt: null,
    openingCashAdjustment: 0,
    countedCash: null,
    explanation: null,
    ...meta(at(0, 7)),
  });
}

function appendHistoricalShift(
  data: DemoData,
  { at, meta }: DemoCalendar,
  day: number,
  half: number,
) {
  const id = data.cashierShift.length + 1;
  const safeDepositAdjustment = id % 13 === 0 ? -100000 : 0;
  data.cashierShift.push({
    id,
    employeeId: half ? 5 : 4,
    previousShiftId: id === 1 ? null : id - 1,
    openedAt: at(day, half ? 15 : 7),
    closedAt: at(day, half ? 23 : 15),
    openingCashAdjustment: id === 1 ? 500000 : safeDepositAdjustment,
    countedCash: 0,
    explanation: null,
    ...meta(at(day, half ? 15 : 7)),
  });
}

export function addPendingCollections(
  data: DemoData,
  { at, meta }: DemoCalendar,
) {
  (["PENDING", "RECONCILIATION_REQUIRED"] as const).forEach((status, index) => {
    const order = data.order.find((row) => row.id === 86 + index)!;
    const id = data.paymentTransaction.length + 1;
    data.paymentTransaction.push({
      id,
      receivedInShiftId: 59,
      kind: "COLLECTION",
      method: "BANK_TRANSFER",
      amount: order.totalAmount,
      status,
      cashTendered: null,
      transferContent: `CAFEINN ORDER ${order.id}`,
      bankReference: `DEMO-UNSETTLED-${id}`,
      requestKey: null,
      requestFingerprint: null,
      targetOrderId: null,
      expiresAt: null,
      qrPayload: null,
      webhookPayloadHash: null,
      reconciliationNote: null,
      ...meta(at(0, 10, 30)),
    });
    data.paymentAllocation.push({
      id: data.paymentAllocation.length + 1,
      transactionId: id,
      orderId: order.id,
      eventSurchargeId: null,
      roomRentalId: null,
      amount: order.totalAmount,
      createdAt: at(0, 10, 30),
    });
  });
}

export function addDemoRefunds(data: DemoData, { meta }: DemoCalendar) {
  (
    [
      "PENDING_APPROVAL",
      "APPROVED",
      "REJECTED",
      "COMPLETED",
      "FAILED",
      "COMPLETED",
    ] as const
  ).forEach((status, index) => {
    const allocation = data.paymentAllocation.filter(
      (row) => row.orderId !== null,
    )[index];
    const original = data.paymentTransaction.find(
      (row) => row.id === allocation.transactionId,
    )!;
    const amount =
      index === 5 ? allocation.amount : Math.floor(allocation.amount / 4);
    const time = new Date(original.createdAt.getTime() + 15 * 60000);
    let refundTransactionId: number | null = null;
    if (status === "COMPLETED") {
      refundTransactionId = data.paymentTransaction.length + 1;
      data.paymentTransaction.push({
        ...original,
        id: refundTransactionId,
        kind: "REFUND",
        amount,
        cashTendered: null,
        bankReference:
          original.method === "BANK_TRANSFER" ? `DEMO-REFUND-${index}` : null,
        ...meta(time),
      });
      data.paymentAllocation.push({
        ...allocation,
        id: data.paymentAllocation.length + 1,
        transactionId: refundTransactionId,
        amount,
        createdAt: time,
      });
    }
    data.refundRequest.push({
      id: index + 1,
      allocationId: allocation.id,
      amount,
      reason: "Demo customer refund request",
      status,
      requestedById: null,
      requestKey: null,
      requestFingerprint: null,
      returnedItems: null,
      reviewerId: status === "PENDING_APPROVAL" ? null : 1,
      approvalBasis:
        status === "PENDING_APPROVAL"
          ? null
          : "Receipt and customer request reviewed",
      approvedAt: ["APPROVED", "COMPLETED", "FAILED"].includes(status)
        ? time
        : null,
      refundTransactionId,
      ...meta(time),
    });
  });
}

export function closeDemoShifts(data: DemoData) {
  // Closing balance carries into the next shift; cash tender change is not revenue.
  let previousCash = 0;
  data.cashierShift.forEach((shift) => {
    const movement = data.paymentTransaction
      .filter(
        (tx) =>
          tx.receivedInShiftId === shift.id &&
          tx.status === "SUCCEEDED" &&
          tx.method === "CASH",
      )
      .reduce(
        (sum, tx) => sum + (tx.kind === "COLLECTION" ? tx.amount : -tx.amount),
        0,
      );
    if (shift.closedAt) {
      const discrepancy = shift.id === 20 ? -10000 : 0;
      shift.countedCash =
        previousCash + shift.openingCashAdjustment + movement + discrepancy;
      const depositExplanation =
        shift.openingCashAdjustment < 0
          ? "Cash removed for safe deposit."
          : null;
      shift.explanation = discrepancy
        ? "Cash count short by VND 10,000; recorded for review."
        : depositExplanation;
      previousCash = shift.countedCash;
      shift.updatedAt = shift.closedAt;
    }
  });
}

export function addDemoExpenses(
  data: DemoData,
  { at, date, meta }: DemoCalendar,
  mode: DemoMode,
) {
  (["F", "H1", "H2", "H3", "H4", "H5"] as const).forEach((category, i) => {
    for (let week = 0; week < 4; week++)
      data.expenseEntry.push({
        id: data.expenseEntry.length + 1,
        category,
        amount: (i + 1) * 100000 + week * 10000,
        occurredOn: date(-28 + week * 7),
        documentNumber: `DEMO-EXP-${i}-${week}`,
        ...(mode === "current" && { sourceCode: `DEMO-EXP-${i}-${week}` }),
        allocationBasis: "Actual expense for this reporting period",
        description: `Demo ${category} expense`,
        ...meta(at(-28 + week * 7)),
      });
  });
}
