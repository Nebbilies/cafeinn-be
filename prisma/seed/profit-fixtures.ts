import { formatDatabaseDate } from "../../src/common/utils/calendar-date.ts";
import { vietnamDate } from "../../src/common/utils/time-interval.ts";
import { expenseDto } from "../../src/modules/expenses/expenses.presenter.ts";
import {
  REPORT_EXPENSE_CODES,
  REPORT_LINE_CODES,
} from "../../src/modules/profit-reports/constants/profit-reports.constants.ts";
import { expenseGroups } from "../../src/modules/profit-reports/utils/expense-confirmation.ts";
import type { ExpenseLineEvidence } from "../../src/modules/profit-reports/profit-reports.schema.ts";
import type { DemoData } from "./data-types.ts";

type DemoDates = {
  date: (day: number) => Date;
  at: (day: number, hour?: number) => Date;
};
type Contribution = { sourceId: string; amount: number; occurredOn: string };
type DemoProfitEvidence = {
  expenseEvidence: {
    code: (typeof REPORT_EXPENSE_CODES)[number];
    evidence: ExpenseLineEvidence;
  }[];
  revenueEvidence: { code: "A" | "B" | "C" | "D"; entries: Contribution[] }[];
};

export function addDemoProfitReports(
  data: DemoData,
  { date, at }: DemoDates,
  legacy = false,
  upgrading = false,
) {
  const createdAt = at(0, 8);
  const meta = { createdAt, updatedAt: createdAt };
  const evidence = new Map<number, DemoProfitEvidence>();
  for (let id = 1; id <= 3; id++) {
    const fromDate = date(id === 3 ? -40 : id === 1 ? -29 : 0);
    const toDate = date(id === 3 ? -40 : id === 1 ? -1 : 0);
    const period = {
      fromDate: formatDatabaseDate(fromDate),
      toDate: formatDatabaseDate(toDate),
    };
    const inPeriod = (day: string) =>
      day >= period.fromDate && day <= period.toDate;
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
    const groups = expenseGroups(period, expenses);
    const quantities = data.auditLog.filter(
      (event) =>
        event.action === "ITEM_PREPARED" &&
        inPeriod(vietnamDate(event.createdAt)),
    );
    const revenue = {
      A: quantities.map((event) => {
        const details = event.details as {
          quantity: number;
          unitPrice: number;
        };
        return {
          sourceId: String(event.id),
          amount: details.quantity * details.unitPrice,
          occurredOn: vietnamDate(event.createdAt),
        };
      }),
      B: data.eventSurcharge.flatMap((charge) => {
        const checkIn = data.eventCheckIn.find(
          (row) => row.id === charge.checkInId,
        )!;
        const occurredOn = vietnamDate(checkIn.createdAt);
        return inPeriod(occurredOn)
          ? [{ sourceId: String(charge.id), amount: charge.amount, occurredOn }]
          : [];
      }),
      C: data.roomRental.flatMap((rental) =>
        rental.checkedOutAt &&
        rental.amount !== null &&
        inPeriod(vietnamDate(rental.checkedOutAt))
          ? [
              {
                sourceId: String(rental.id),
                amount: rental.amount,
                occurredOn: vietnamDate(rental.checkedOutAt),
              },
            ]
          : [],
      ),
      D: upgrading
        ? []
        : data.refundRequest
            .filter(
              (request) =>
                request.status === "COMPLETED" &&
                inPeriod(vietnamDate(request.updatedAt)),
            )
            .map((request) => ({
              sourceId: String(request.id),
              amount: request.amount,
              occurredOn: vietnamDate(request.updatedAt),
            })),
    };
    const active = id === 1;
    const missingCost = id === 2;
    const missingRecognition = upgrading;
    const checked = active && !upgrading;
    const dataCompleteness =
      missingCost || missingRecognition ? "MISSING_DATA" : "COMPLETE";
    data.profitReport.push({
      id,
      fromDate,
      toDate,
      version: 1,
      status: checked ? "CHECKED" : "PROVISIONAL",
      dataCompleteness,
      reviewerId: checked ? 1 : null,
      checkedAt: checked ? createdAt : null,
      notes: missingCost
        ? "Current-day expenses not yet entered."
        : missingRecognition
          ? "Legacy preparation and deduction evidence is incomplete."
          : null,
      ...meta,
    });

    for (const code of REPORT_LINE_CODES) {
      const group = groups.find((row) => row.code === code);
      const missing = group
        ? missingCost
        : missingRecognition && (code === "A" || code === "D");
      const amount = legacy
        ? legacyAmount(data, code, active)
        : (group?.recordedAmount ??
          revenue[code as keyof typeof revenue].reduce(
            (sum, entry) => sum + entry.amount,
            0,
          ));
      data.profitReportLine.push({
        reportId: id,
        id: code,
        amount: missing ? null : amount,
        dataStatus: missing
          ? "MISSING_DATA"
          : amount === 0
            ? "NO_ACTIVITY"
            : "AVAILABLE",
        notes: missing
          ? group
            ? "Awaiting expense documents"
            : "Legacy source evidence is incomplete."
          : null,
        ...meta,
      });
    }
    evidence.set(id, {
      expenseEvidence: groups.map(({ code, digest, entries }) => ({
        code,
        evidence: {
          expenseDigest: digest,
          confirmedById: missingCost ? null : 1,
          entries,
        },
      })),
      revenueEvidence: (["A", "B", "C", "D"] as const).map((code) => ({
        code,
        entries: revenue[code],
      })),
    });
  }
  return evidence;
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
