import { formatDatabaseDate } from "../../src/common/utils/calendar-date.ts";
import { vietnamDate } from "../../src/common/utils/time-interval.ts";
import { expenseDto } from "../../src/modules/expenses/expenses.presenter.ts";
import {
  REPORT_LINE_CODES,
  REVENUE_CODES,
} from "../../src/modules/profit-reports/constants/profit-reports.constants.ts";
import { expenseGroups } from "../../src/modules/profit-reports/utils/expense-confirmation.ts";
import type { ReportSnapshotEvidence, RevenueLineEvidence } from "../../src/modules/profit-reports/profit-reports.schema.ts";
import { numericSourceKey } from "../../src/modules/profit-reports/profit-revenue-source.schema.ts";
import { keyedDeduction, refundRevenueEntry, revenueGroup, timedRevenueEntry } from "../../src/modules/profit-reports/utils/revenue-confirmation.ts";
import type { DemoData } from "./data-types.ts";
import { demoRefundImpact } from "./demo-refund-evidence.ts";

type DemoDates = {
  date: (day: number) => Date;
  at: (day: number, hour?: number) => Date;
};
type Contribution = RevenueLineEvidence["entries"][number];

const reportPeriods = [
  { id: 1, fromDay: -29, toDay: -1 },
  { id: 2, fromDay: 0, toDay: 0 },
  { id: 3, fromDay: -40, toDay: -40 },
];

type Period = { fromDate: string; toDate: string };
type ExpenseGroup = ReturnType<typeof expenseGroups>[number];
type ReportLine = DemoData["profitReportLine"][number];

export function addDemoProfitReports(
  data: DemoData,
  { date, at }: DemoDates,
  legacy = false,
  upgrading = false,
) {
  const createdAt = at(0, 8);
  const meta = { createdAt, updatedAt: createdAt };
  const evidence = new Map<number, ReportSnapshotEvidence>();
  for (const { id, fromDay, toDay } of reportPeriods) {
    const fromDate = date(fromDay);
    const toDate = date(toDay);
    const period = {
      fromDate: formatDatabaseDate(fromDate),
      toDate: formatDatabaseDate(toDate),
    };
    const inPeriod = (day: string) =>
      day >= period.fromDate && day <= period.toDate;
    const groups = collectExpenses(data, period, inPeriod);
    const revenue = collectRevenue(data, inPeriod, upgrading);
    const report = demoReport(id, fromDate, toDate, createdAt, upgrading);
    data.profitReport.push(report);
    for (const code of REPORT_LINE_CODES) {
      const group = groups.find((row) => row.code === code);
      data.profitReportLine.push({
        ...demoReportLine(data, id, code, group, revenue, legacy, upgrading),
        ...meta,
      });
    }
    evidence.set(id, {
      expenseEvidence: groups.map(({ code, digest, entries, canConfirm }) => ({
        code,
        evidence: {
          expenseDigest: digest,
          confirmedById: id !== 2 && canConfirm ? 1 : null,
          entries,
        },
      })),
      revenueEvidence: REVENUE_CODES.map((code) => {
        if (legacy || upgrading || report.dataCompleteness !== "COMPLETE")
          return { code, entries: revenue[code] };
        const group = revenueGroup(period, code, { entries: revenue[code], issues: [] });
        return { code, entries: group.entries, revenueDigest: group.digest, confirmedById: 1 };
      }),
    });
  }
  return evidence;
}

function collectExpenses(
  data: DemoData,
  period: Period,
  inPeriod: (day: string) => boolean,
) {
  const expenses = data.expenseEntry
    .filter((entry) => inPeriod(formatDatabaseDate(entry.occurredOn)))
    .map((entry) =>
      expenseDto(
        {
          ...entry,
          revision: 1,
          voidedAt: null,
          sourceCode: entry.sourceCode ?? null,
        },
        entry.sourceCode
          ? {
              allocationEndsOn: formatDatabaseDate(entry.occurredOn),
              monthlyStatementReceivedOn: null,
            }
          : undefined,
      ),
    );
  return expenseGroups(period, expenses);
}

function collectRevenue(
  data: DemoData,
  inPeriod: (day: string) => boolean,
  upgrading: boolean,
) {
  return {
    A: collectPreparedItems(data, inPeriod),
    B: collectCheckInSurcharges(data, inPeriod),
    C: collectCheckedOutRoomCharges(data, inPeriod),
    D: upgrading ? [] : collectCompletedRefunds(data, inPeriod),
  };
}

function collectPreparedItems(
  data: DemoData,
  inPeriod: (day: string) => boolean,
): Contribution[] {
  return data.auditLog.flatMap((event) => {
    if (event.action !== "ITEM_PREPARED") return [];
    const occurredOn = vietnamDate(event.createdAt);
    if (!inPeriod(occurredOn)) return [];
    const { quantity, unitPrice } = event.details as {
      quantity: number;
      unitPrice: number;
    };
    const amount = quantity * unitPrice;
    const { id } = numericSourceKey.parse(event.entityKey);
    return [timedRevenueEntry(`preparation:${event.id}`, amount, event.createdAt, `OrderItem:${id}`)];
  });
}

function collectCheckInSurcharges(
  data: DemoData,
  inPeriod: (day: string) => boolean,
): Contribution[] {
  return data.eventSurcharge.flatMap((charge) => {
    const checkIn = data.eventCheckIn.find(
      (row) => row.id === charge.checkInId,
    )!;
    const occurredOn = vietnamDate(checkIn.createdAt);
    return inPeriod(occurredOn)
      ? [timedRevenueEntry(`surcharge:${charge.id}`, charge.amount, checkIn.createdAt, `EventCheckIn:${checkIn.id}`)]
      : [];
  });
}

function collectCheckedOutRoomCharges(
  data: DemoData,
  inPeriod: (day: string) => boolean,
): Contribution[] {
  return data.roomRental.flatMap((rental) => {
    if (!rental.checkedOutAt || rental.amount === null) return [];
    const occurredOn = vietnamDate(rental.checkedOutAt);
    return inPeriod(occurredOn)
      ? [timedRevenueEntry(`rental:${rental.id}`, rental.amount, rental.checkedOutAt, `RoomRental:${rental.id}`)]
      : [];
  });
}

function collectCompletedRefunds(
  data: DemoData,
  inPeriod: (day: string) => boolean,
): Contribution[] {
  return data.refundRequest.flatMap((request) => {
    if (request.status !== "COMPLETED") return [];
    const occurredOn = vietnamDate(request.updatedAt);
    return inPeriod(occurredOn)
      ? [keyedDeduction(refundRevenueEntry(request, request.refundTransactionId!, request.updatedAt), demoRefundImpact(request.id).key)]
      : [];
  });
}

function demoReport(
  id: number,
  fromDate: Date,
  toDate: Date,
  createdAt: Date,
  upgrading: boolean,
): DemoData["profitReport"][number] {
  const missingCost = id === 2;
  const checked = id === 1 && !upgrading;
  const recognitionNote = upgrading
    ? "Legacy preparation and deduction evidence is incomplete."
    : null;
  return {
    id,
    fromDate,
    toDate,
    version: 1,
    status: checked ? "CHECKED" : "PROVISIONAL",
    dataCompleteness: missingCost || upgrading ? "MISSING_DATA" : "COMPLETE",
    reviewerId: checked ? 1 : null,
    checkedAt: checked ? createdAt : null,
    notes: missingCost
      ? "Current-day expenses not yet entered."
      : recognitionNote,
    createdAt,
    updatedAt: createdAt,
  };
}

function demoReportLine(
  data: DemoData,
  reportId: number,
  code: ReportLine["id"],
  group: ExpenseGroup | undefined,
  revenue: ReturnType<typeof collectRevenue>,
  legacy: boolean,
  upgrading: boolean,
): Omit<ReportLine, "createdAt" | "updatedAt"> {
  const missing = group
    ? reportId === 2
    : upgrading && (code === "A" || code === "D");
  if (missing) {
    const notes = group
      ? "Awaiting expense documents"
      : "Legacy source evidence is incomplete.";
    return {
      reportId,
      id: code,
      amount: null,
      dataStatus: "MISSING_DATA",
      notes,
    };
  }
  const amount = legacy
    ? legacyAmount(data, code, reportId === 1)
    : (group?.recordedAmount ??
      revenue[code as keyof typeof revenue].reduce(
        (sum, entry) => sum + entry.amount,
        0,
      ));
  return {
    reportId,
    id: code,
    amount,
    dataStatus: amount === 0 ? "NO_ACTIVITY" : "AVAILABLE",
    notes: null,
  };
}

function legacyAmount(
  data: DemoData,
  code: (typeof REPORT_LINE_CODES)[number],
  active: boolean,
) {
  if (!active) return 0;
  if (code === "D")
    return data.paymentTransaction
      .filter((tx) => tx.kind === "REFUND" && tx.status === "SUCCEEDED")
      .reduce((sum, tx) => sum + tx.amount, 0);
  if (code !== "A" && code !== "B" && code !== "C")
    return data.expenseEntry
      .filter((row) => row.category === code)
      .reduce((sum, row) => sum + row.amount, 0);
  const source = { A: "orderId", B: "roomRentalId", C: "eventSurchargeId" }[
    code
  ] as "orderId" | "roomRentalId" | "eventSurchargeId";
  return data.paymentAllocation
    .filter(
      (row) =>
        row[source] !== null &&
        data.paymentTransaction.some(
          (tx) =>
            tx.id === row.transactionId &&
            tx.kind === "COLLECTION" &&
            tx.status === "SUCCEEDED",
        ),
    )
    .reduce((sum, row) => sum + row.amount, 0);
}
