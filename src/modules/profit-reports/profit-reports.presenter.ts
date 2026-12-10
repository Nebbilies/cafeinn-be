import { formatDatabaseDate } from "../../common/utils/calendar-date.ts";
import type {
  ProfitReport,
  ProfitReportLine,
} from "../../generated/prisma/client.ts";
import {
  PROFIT_SCOPE,
  REPORT_LINE_CODES,
} from "./constants/profit-reports.constants.ts";
import type {
  ProfitReportDto,
  ReportSnapshotEvidence,
} from "./profit-reports.schema.ts";
import { calculateProfit } from "./utils/report-calculations.ts";

export function reportSummary(report: ProfitReport) {
  return {
    id: report.id,
    version: report.version,
    status: report.status,
    dataCompleteness: report.dataCompleteness,
    fromDate: formatDatabaseDate(report.fromDate),
    toDate: formatDatabaseDate(report.toDate),
    currency: "VND" as const,
    createdAt: report.createdAt.toISOString(),
    reviewerId: report.reviewerId,
    checkedAt: report.checkedAt?.toISOString() ?? null,
    notes: report.notes,
  };
}

export function reportDetail(
  report: ProfitReport & { profitReportLines: ProfitReportLine[] },
  createdById: number | null,
  { expenseEvidence, revenueEvidence }: ReportSnapshotEvidence,
): ProfitReportDto {
  const lines = REPORT_LINE_CODES.map((code) => {
    const line = report.profitReportLines.find(({ id }) => id === code);
    if (!line) throw new Error("Report line missing from stored snapshot.");
    const revenue = revenueEvidence?.find((entry) => entry.code === code);
    return {
      code,
      amount: line.amount,
      dataStatus: line.dataStatus,
      notes: line.notes,
      expenseEvidence:
        expenseEvidence.find((entry) => entry.code === code)?.evidence ?? null,
      ...(revenue && { revenueEvidence: {
        entries: revenue.entries,
        confirmedById: revenue.confirmedById,
        revenueDigest: revenue.revenueDigest,
      } }),
    };
  });
  return {
    ...reportSummary(report),
    createdById,
    lines,
    totals: calculateProfit(lines),
    scope: PROFIT_SCOPE,
  };
}
