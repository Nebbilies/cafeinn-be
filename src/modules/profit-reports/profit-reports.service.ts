import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import {
  REPORTS_MANAGE_PERMISSION,
  REPORTS_READ_PERMISSION,
} from "../../common/constants/permissions.constants.ts";
import { pageResult } from "../../common/pagination.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import { authorize } from "../auth/auth.service.ts";
import {
  listPeriodExpenses,
  lockPeriodExpenseRevisions,
} from "../expenses/expenses.public.ts";
import {
  MAX_REPORT_EXPENSES,
  PROFIT_REPORT_AUDIT_ENTITY,
} from "./constants/profit-reports.constants.ts";
import { periodRevenueGroups } from "./profit-revenue.ts";
import { reportDetail, reportSummary } from "./profit-reports.presenter.ts";
import {
  checkReport,
  findReportCreation,
  findReportPage,
  insertReport,
  latestReportVersion,
  requireReport,
} from "./profit-reports.repository.ts";
import {
  reportSnapshotAudit,
  type CreateReport,
  type ProfitReportDto,
  type ReportList,
  type ReportPeriod,
} from "./profit-reports.schema.ts";
import {
  expenseGroups,
  expenseReportLines,
} from "./utils/expense-confirmation.ts";
import { reportCsv } from "./utils/report-csv.ts";
import { revenueReportLines } from "./utils/revenue-confirmation.ts";

async function periodGroups(tx: Transaction, period: ReportPeriod) {
  const rows = await listPeriodExpenses(
    tx,
    period.fromDate,
    period.toDate,
    MAX_REPORT_EXPENSES + 1,
  );
  if (rows.length > MAX_REPORT_EXPENSES)
    throw new ApiError(422, "REPORT_PERIOD_TOO_LARGE");
  return expenseGroups(period, rows);
}

async function lockReviewedExpenses(tx: Transaction, report: ProfitReportDto) {
  const groups = await periodGroups(tx, report);
  if (
    groups.some(
      ({ code, digest, canConfirm }) =>
        !canConfirm ||
        report.lines.find((line) => line.code === code)?.expenseEvidence
          ?.expenseDigest !== digest,
    )
  ) {
    throw new ApiError(409, "REPORT_EXPENSES_CHANGED");
  }

  // A locking read sees commits newer than the snapshot used for the digests.
  const reviewedRevisions = new Map(
    groups.flatMap(({ entries }) =>
      entries.map(({ id, revision }) => [id, revision] as const),
    ),
  );
  const currentRevisions = await lockPeriodExpenseRevisions(
    tx,
    report.fromDate,
    report.toDate,
    MAX_REPORT_EXPENSES + 1,
  );
  if (
    currentRevisions.length !== reviewedRevisions.size ||
    currentRevisions.some(
      ({ id, revision }) => reviewedRevisions.get(id) !== revision,
    )
  ) {
    throw new ApiError(409, "REPORT_EXPENSES_CHANGED");
  }
}

async function snapshot(tx: Transaction, id: number) {
  const report = await requireReport(tx, id);
  const creation = await findReportCreation(tx, id);
  const parsed = reportSnapshotAudit.safeParse(creation?.details);
  if (!parsed.success) throw new ApiError(409, "REPORT_SNAPSHOT_UNAVAILABLE");
  return reportDetail(report, creation?.employeeId ?? null, parsed.data);
}

async function verifyReviewedRevenue(tx: Transaction, report: ProfitReportDto) {
  const groups = await periodRevenueGroups(tx, report);
  for (const group of groups) {
    const line = report.lines.find(({ code }) => code === group.code);
    if (
      !line?.revenueEvidence?.confirmedById ||
      !line.revenueEvidence.revenueDigest
    )
      throw new ApiError(409, "REPORT_REVENUE_UNVERIFIED");
    const status = group.entries.length ? "AVAILABLE" : "NO_ACTIVITY";
    if (
      !group.canConfirm ||
      line.revenueEvidence.revenueDigest !== group.digest ||
      line.amount !== group.recordedAmount ||
      line.dataStatus !== status
    )
      throw new ApiError(409, "REPORT_REVENUE_CHANGED");
  }
}

export async function listProfitReports(token: string, query: ReportList) {
  await transaction((tx) => authorize(tx, token, REPORTS_READ_PERMISSION));
  const { rows, count } = await transaction(
    (tx) => findReportPage(tx, query),
    "RepeatableRead",
  );
  return pageResult(rows.map(reportSummary), query, count);
}

export function profitReportDetail(token: string, id: number) {
  return transaction(async (tx) => {
    await authorize(tx, token, REPORTS_READ_PERMISSION);
    return snapshot(tx, id);
  });
}

export function reportExpenseSummary(token: string, period: ReportPeriod) {
  return transaction(async (tx) => {
    await authorize(tx, token, REPORTS_MANAGE_PERMISSION);
    const groups = await periodGroups(tx, period);
    return {
      ...period,
      categories: groups.map(
        ({ code, recordedAmount, entries, digest, canConfirm }) => ({
          code,
          recordedAmount,
          entryCount: entries.length,
          digest,
          canConfirm,
        }),
      ),
    };
  });
}

export function reportRevenueSummary(token: string, period: ReportPeriod) {
  return transaction(async (tx) => {
    await authorize(tx, token, REPORTS_MANAGE_PERMISSION);
    const groups = await periodRevenueGroups(tx, period);
    return {
      ...period,
      lines: groups.map(
        ({ code, recordedAmount, entries, digest, canConfirm, issues }) => ({
          code,
          recordedAmount,
          entryCount: entries.length,
          digest,
          canConfirm,
          issues,
        }),
      ),
    };
  }, "RepeatableRead");
}

export async function createProfitReport(token: string, input: CreateReport) {
  try {
    return await transaction(async (tx) => {
      const actor = await authorize(tx, token, REPORTS_MANAGE_PERMISSION);
      const groups = await periodGroups(tx, input);
      const costs = expenseReportLines(
        groups,
        input.expenseConfirmations,
        actor.id,
      );
      const expenseEvidence = costs.map(({ id, evidence }) => ({
        code: id,
        evidence,
      }));
      const costLines = costs.map(({ id, amount, dataStatus, notes }) => ({
        id,
        amount,
        dataStatus,
        notes,
      }));
      const revenue = revenueReportLines(
        await periodRevenueGroups(tx, input),
        input.revenueConfirmations,
        actor.id,
      );
      const revenueEvidence = revenue.map(({ id, evidence }) => ({
        code: id,
        ...evidence,
      }));
      const version = await latestReportVersion(tx, input);
      const report = await insertReport(tx, input, version, input.notes, [
        ...revenue.map(({ id, amount, dataStatus, notes }) => ({
          id,
          amount,
          dataStatus,
          notes,
        })),
        ...costLines,
      ]);
      await audit(tx, {
        employeeId: actor.id,
        action: "REPORT_CREATED",
        entityType: PROFIT_REPORT_AUDIT_ENTITY,
        entityKey: { id: report.id },
        details: { expenseEvidence, revenueEvidence },
      });
      return reportDetail(report, actor.id, {
        expenseEvidence,
        revenueEvidence,
      });
    }, "RepeatableRead");
  } catch (error) {
    if (
      error instanceof Prisma.PrismaClientKnownRequestError &&
      error.code === "P2002"
    ) {
      throw new ApiError(409, "REPORT_VERSION_CONFLICT");
    }
    throw error;
  }
}

export async function reviewProfitReport(token: string, id: number) {
  const reviewed = await transaction(async (tx) => {
    const actor = await authorize(tx, token, REPORTS_MANAGE_PERMISSION);
    const report = await snapshot(tx, id);
    if (report.status === "CHECKED") return report;
    if (
      report.dataCompleteness !== "COMPLETE" ||
      report.lines.some(({ dataStatus }) => dataStatus === "MISSING_DATA")
    ) {
      throw new ApiError(409, "REPORT_DATA_INCOMPLETE");
    }
    await verifyReviewedRevenue(tx, report);
    await lockReviewedExpenses(tx, report);
    const result = await checkReport(tx, id, actor.id);
    if (result.count === 0) return null;
    await audit(tx, {
      employeeId: actor.id,
      action: "REPORT_CHECKED",
      entityType: PROFIT_REPORT_AUDIT_ENTITY,
      entityKey: { id },
      details: { version: report.version },
    });
    return snapshot(tx, id);
  }, "RepeatableRead");

  if (reviewed) return reviewed;
  // A concurrent check won. Read its committed result outside the original snapshot.
  return transaction(async (tx) => {
    await authorize(tx, token, REPORTS_MANAGE_PERMISSION);
    return snapshot(tx, id);
  });
}

export function exportProfitReport(
  token: string,
  id: number,
  recordExport: boolean,
) {
  return transaction(async (tx) => {
    const actor = await authorize(tx, token, REPORTS_READ_PERMISSION);
    const report = await snapshot(tx, id);
    const csv = reportCsv(report);
    if (recordExport) {
      await audit(tx, {
        employeeId: actor.id,
        action: "REPORT_EXPORTED",
        entityType: PROFIT_REPORT_AUDIT_ENTITY,
        entityKey: { id },
        details: { version: report.version, format: "csv" },
      });
    }
    return {
      csv,
      filename: `profit-report-${report.id}-v${report.version}.csv`,
    };
  });
}
