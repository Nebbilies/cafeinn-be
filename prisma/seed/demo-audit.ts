import type { DemoData } from "./data-types.ts";
import type { DemoMode } from "./demo-calendar.ts";
import { demoRefundImpact } from "./demo-refund-evidence.ts";
import type { addDemoProfitReports } from "./profit-fixtures.ts";

type AuditRecord = DemoData["auditLog"][number];

function demoAuditor(data: DemoData) {
  return (
    action: AuditRecord["action"],
    entityType: string,
    id: number,
    time: Date,
    details: AuditRecord["details"] = {},
    employeeId = 1,
  ) => {
    data.auditLog.push({
      id: BigInt(data.auditLog.length + 1),
      action,
      entityType,
      entityKey: { id },
      details,
      employeeId,
      createdAt: time,
    });
  };
}

type DemoAudit = ReturnType<typeof demoAuditor>;

export function addDemoAuditHistory(
  data: DemoData,
  reports: ReturnType<typeof addDemoProfitReports>,
  mode: DemoMode,
) {
  const audit = demoAuditor(data);
  auditPayments(data, audit, mode);
  auditRoomUsage(data, audit);
  auditReports(data, audit, reports, mode);
}

function auditPayments(data: DemoData, audit: DemoAudit, mode: DemoMode) {
  data.paymentTransaction.forEach((row) => {
    if (row.status === "SUCCEEDED" && row.kind === "COLLECTION")
      audit(
        "PAYMENT_CONFIRMED",
        "PaymentTransaction",
        row.id,
        row.updatedAt,
        { amount: row.amount },
        data.cashierShift.find((shift) => shift.id === row.receivedInShiftId)!
          .employeeId,
      );
    if (row.status === "RECONCILIATION_REQUIRED")
      audit("PAYMENT_MISMATCH", "PaymentTransaction", row.id, row.updatedAt);
  });
  data.receipt.forEach((row) =>
    audit("RECEIPT_ISSUED", "Receipt", row.id, row.createdAt),
  );
  data.refundRequest.forEach((row) => {
    audit("REFUND_REQUESTED", "RefundRequest", row.id, row.createdAt);
    if (row.approvedAt)
      audit("REFUND_APPROVED", "RefundRequest", row.id, row.approvedAt);
    if (row.status === "REJECTED")
      audit("REFUND_REJECTED", "RefundRequest", row.id, row.updatedAt);
    if (row.status === "COMPLETED")
      audit("REFUND_COMPLETED", "RefundRequest", row.id, row.updatedAt, {
        transactionId: row.refundTransactionId!,
        amount: row.amount,
        // Current demo refunds reverse completed, billable item sales.
        ...(mode === "current" && {
          revenueImpact: demoRefundImpact(row.id),
        }),
      });
  });
}

function auditRoomUsage(data: DemoData, audit: DemoAudit) {
  data.roomRental.forEach((row) => {
    audit("ROOM_CHECKED_IN", "RoomRental", row.id, row.checkedInAt);
    if (row.checkedOutAt)
      audit("ROOM_CHECKED_OUT", "RoomRental", row.id, row.checkedOutAt);
    if (row.id === 2 || row.id === 4)
      audit("ROOM_MOVED", "RoomRental", row.id, row.checkedInAt, {
        oldRentalId: row.id - 1,
        newRentalId: row.id,
        orderId: row.roomChargeOrderId!,
      });
    if (row.roomChargeOrderId === 111)
      audit(
        "ROOM_EXTENDED",
        "RoomRental",
        row.id,
        new Date(row.checkedInAt.getTime() + 3600000),
        {
          oldExpectedCheckout: new Date(
            row.checkedInAt.getTime() + 7200000,
          ).toISOString(),
          newExpectedCheckout: row.expectedCheckoutAt.toISOString(),
        },
      );
  });
  data.eventCheckIn.forEach((row) =>
    audit("CHECKIN_RECORDED", "EventCheckIn", row.id, row.createdAt, {
      guestCount: row.guestCount,
    }),
  );
  data.cashierShift.forEach((row) => {
    audit(
      "SHIFT_OPENED",
      "CashierShift",
      row.id,
      row.openedAt,
      {},
      row.employeeId,
    );
    if (row.closedAt)
      audit(
        "SHIFT_CLOSED",
        "CashierShift",
        row.id,
        row.closedAt,
        {},
        row.employeeId,
      );
  });
}

function auditReports(
  data: DemoData,
  audit: DemoAudit,
  profitEvidence: ReturnType<typeof addDemoProfitReports>,
  mode: DemoMode,
) {
  data.expenseEntry
    .filter((row) => row.sourceCode)
    .forEach((row) =>
      audit("RECORD_CREATED", "ExpenseEntry", row.id, row.createdAt, {
        after: {
          id: row.id,
          revision: 1,
          allocationEndsOn: row.occurredOn.toISOString().slice(0, 10),
          monthlyStatementReceivedOn: null,
        },
      }),
    );
  data.profitReport.forEach((row) => {
    audit(
      "REPORT_CREATED",
      "ProfitReport",
      row.id,
      row.createdAt,
      mode === "legacy" ? {} : profitEvidence.get(row.id)!,
    );
    if (row.checkedAt)
      audit("REPORT_CHECKED", "ProfitReport", row.id, row.checkedAt);
  });
}
