import { ApiError } from "../../common/api-error.ts";
import { VIETNAM_OFFSET } from "../../common/constants/time.constants.ts";
import { pageOffset } from "../../common/pagination.ts";
import { toDatabaseDate } from "../../common/utils/calendar-date.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { Prisma } from "../../generated/prisma/client.ts";
import {
  MAX_REPORT_VERSION,
  PROFIT_REPORT_AUDIT_ENTITY,
} from "./constants/profit-reports.constants.ts";
import type { ReportList, ReportPeriod } from "./profit-reports.schema.ts";

function dates({ fromDate, toDate }: ReportPeriod) {
  return { fromDate: toDatabaseDate(fromDate), toDate: toDatabaseDate(toDate) };
}

export async function findReportPage(tx: Transaction, query: ReportList) {
  const where: Prisma.ProfitReportWhereInput = {
    fromDate: query.fromDate
      ? { gte: toDatabaseDate(query.fromDate) }
      : undefined,
    toDate: query.toDate ? { lte: toDatabaseDate(query.toDate) } : undefined,
    status: query.status,
  };
  const rows = await tx.profitReport.findMany({
    where,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    skip: pageOffset(query),
    take: query.pageSize,
  });
  return { rows, count: await tx.profitReport.count({ where }) };
}

export async function requireReport(tx: Transaction, id: number) {
  const report = await tx.profitReport.findUnique({
    where: { id },
    include: { profitReportLines: true },
  });
  if (!report) throw new ApiError(404, "PROFIT_REPORT_NOT_FOUND");
  return report;
}

export async function latestReportVersion(
  tx: Transaction,
  period: ReportPeriod,
) {
  const latest = await tx.profitReport.findFirst({
    where: dates(period),
    orderBy: { version: "desc" },
    select: { version: true },
  });
  const version = (latest?.version ?? 0) + 1;
  if (version > MAX_REPORT_VERSION)
    throw new ApiError(409, "REPORT_VERSION_LIMIT");
  return version;
}

export function insertReport(
  tx: Transaction,
  period: ReportPeriod,
  version: number,
  notes: string | undefined,
  lines: Prisma.ProfitReportLineCreateWithoutReportInput[],
) {
  return tx.profitReport.create({
    data: {
      ...dates(period),
      version,
      notes,
      status: "PROVISIONAL",
      dataCompleteness: lines.some(
        ({ dataStatus }) => dataStatus === "MISSING_DATA",
      )
        ? "MISSING_DATA"
        : "COMPLETE",
      profitReportLines: { create: lines },
    },
    include: { profitReportLines: true },
  });
}

export function findReportCreation(tx: Transaction, id: number) {
  return tx.auditLog.findFirst({
    where: {
      entityType: PROFIT_REPORT_AUDIT_ENTITY,
      action: "REPORT_CREATED",
      entityKey: { path: "$.id", equals: id },
    },
    orderBy: { id: "desc" },
    select: { employeeId: true, details: true },
  });
}

export function checkReport(tx: Transaction, id: number, reviewerId: number) {
  return tx.profitReport.updateMany({
    where: { id, status: "PROVISIONAL", dataCompleteness: "COMPLETE" },
    data: { status: "CHECKED", reviewerId, checkedAt: new Date() },
  });
}

export async function hasRevenueActivity(
  tx: Transaction,
  { fromDate, toDate }: ReportPeriod,
) {
  const start = new Date(`${fromDate}T00:00:00${VIETNAM_OFFSET}`);
  const end = new Date(`${toDate}T00:00:00${VIETNAM_OFFSET}`);
  end.setUTCDate(end.getUTCDate() + 1);
  const [row] = await tx.$queryRaw<{ active: boolean | number | bigint }[]>`
    SELECT EXISTS (
      SELECT 1 FROM audit_logs a
      WHERE a.action IN ('ITEM_PREPARED', 'REFUND_COMPLETED') AND a.created_at >= ${start} AND a.created_at < ${end}
    ) OR EXISTS (
      SELECT 1 FROM event_check_ins c JOIN event_surcharges s ON s.check_in_id = c.id
      WHERE c.created_at >= ${start} AND c.created_at < ${end}
    ) OR EXISTS (
      SELECT 1 FROM room_rentals r WHERE r.checked_out_at >= ${start} AND r.checked_out_at < ${end} AND r.amount IS NOT NULL
    ) OR EXISTS (
      SELECT 1 FROM order_items i
      WHERE i.prepared_quantity > 0 AND i.created_at >= ${start} AND i.created_at < ${end}
    ) AS active`;
  return Boolean(row.active);
}
