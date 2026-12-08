import { isDeepStrictEqual } from "node:util";
import { formatDatabaseDate } from "../../src/common/utils/calendar-date.ts";
import type { Transaction } from "../../src/database/transaction.ts";
import type { PrismaClient } from "../../src/generated/prisma/client.ts";
import { classifiedRefundDetails, type VerifiedRefundEvidence } from "../../src/modules/profit-reports/profit-revenue-source.schema.ts";
import { periodRevenueGroups } from "../../src/modules/profit-reports/profit-revenue.ts";
import { findReportCreation } from "../../src/modules/profit-reports/profit-reports.repository.ts";
import { reportSnapshotAudit, type ReportSnapshotEvidence } from "../../src/modules/profit-reports/profit-reports.schema.ts";
import type { DemoData } from "./data-types.ts";
import { buildDemoData } from "./demo-data.ts";
import { DEMO_MARKER } from "./demo-seed.constants.ts";
import { seedMarker } from "./demo-seed.schema.ts";
import { validateDemoData } from "./validate-data.ts";

function requireOriginalFixture(condition: unknown): asserts condition {
  if (!condition) throw new Error("Demo revenue records differ from the current fixture. Confirmation upgrade aborted.");
}

function sameRows<T extends { id: number }>(stored: T[], expected: T[]) {
  const byId = new Map(stored.map((row) => [row.id, row]));
  return stored.length === expected.length && expected.every((row) => isDeepStrictEqual(byId.get(row.id), row));
}

async function verifyRefundAudits(tx: Transaction, fixture: DemoData): Promise<VerifiedRefundEvidence> {
  const refunds = fixture.refundRequest.filter(({ status }) => status === "COMPLETED");
  const refundIds = refunds.map(({ id }) => id);
  const allocationIds = [...new Set(refunds.map(({ allocationId }) => allocationId))];
  const allocations = fixture.paymentAllocation.filter(({ id }) => allocationIds.includes(id));
  const transactionIds = new Set([
    ...allocations.map(({ transactionId }) => transactionId),
    ...refunds.map(({ refundTransactionId }) => refundTransactionId!),
  ]);
  const [storedRefunds, storedAllocations, storedTransactions, audits] = await Promise.all([
    tx.refundRequest.findMany({ where: { id: { in: refundIds } } }),
    tx.paymentAllocation.findMany({ where: { id: { in: allocationIds } } }),
    tx.paymentTransaction.findMany({ where: { id: { in: [...transactionIds] } } }),
    tx.auditLog.findMany({ where: {
      action: "REFUND_COMPLETED", entityType: "RefundRequest",
      OR: refundIds.map((id) => ({ entityKey: { path: "$.id", equals: id } })),
    } }),
  ]);
  requireOriginalFixture(sameRows(storedRefunds, refunds) && sameRows(storedAllocations, allocations));
  requireOriginalFixture(sameRows(storedTransactions, fixture.paymentTransaction.filter(({ id }) => transactionIds.has(id))));
  const originalAudits = fixture.auditLog.filter(({ action }) => action === "REFUND_COMPLETED");
  requireOriginalFixture(audits.length === originalAudits.length);
  const missing = new Map<bigint, ReturnType<typeof classifiedRefundDetails.parse>>();
  for (const expected of originalAudits) {
    const actual = audits.find(({ id }) => id === expected.id);
    if (isDeepStrictEqual(actual, expected)) continue;
    const details = classifiedRefundDetails.parse(expected.details);
    requireOriginalFixture(isDeepStrictEqual(actual, {
      ...expected, details: { transactionId: details.transactionId, amount: details.amount },
    }));
    missing.set(expected.id, details);
  }
  return missing;
}

function previousEvidence(stored: ReportSnapshotEvidence, expected: ReportSnapshotEvidence) {
  const bySource = (a: { sourceId: string }, b: { sourceId: string }) => a.sourceId.localeCompare(b.sourceId);
  const oldRevenue = expected.revenueEvidence!.map(({ code, entries }) => ({
    code,
    entries: entries.map(({ sourceId, amount, occurredOn }) => ({
      sourceId: sourceId.slice(sourceId.indexOf(":") + 1), amount, occurredOn,
    })).toSorted(bySource),
  }));
  return isDeepStrictEqual(stored.expenseEvidence, expected.expenseEvidence)
    && isDeepStrictEqual(stored.revenueEvidence?.map((line) => ({ ...line, entries: line.entries.toSorted(bySource) })), oldRevenue);
}

async function reportsToConfirm(tx: Transaction, fixture: DemoData) {
  const originals = fixture.profitReport.filter(({ dataCompleteness }) => dataCompleteness === "COMPLETE");
  const ids = originals.map(({ id }) => id);
  const actual = await tx.profitReport.findMany({
    where: { id: { in: ids } }, include: { profitReportLines: true },
  });
  const updates = [];
  for (const original of originals) {
    const { id } = original;
    const report = actual.find((row) => row.id === id);
    requireOriginalFixture(report && report.dataCompleteness === "COMPLETE" && report.version === original.version
      && report.fromDate.getTime() === original.fromDate.getTime() && report.toDate.getTime() === original.toDate.getTime());
    const originalLines = fixture.profitReportLine.filter(({ reportId }) => reportId === id);
    requireOriginalFixture(report.profitReportLines.length === originalLines.length && originalLines.every((line) =>
      isDeepStrictEqual(report.profitReportLines.find((stored) => stored.id === line.id), line)));
    const originalAudit = fixture.auditLog.find(({ action, entityKey }) =>
      action === "REPORT_CREATED" && isDeepStrictEqual(entityKey, { id }));
    const expected = reportSnapshotAudit.parse(originalAudit?.details);
    const creation = await findReportCreation(tx, id);
    requireOriginalFixture(creation && creation.employeeId === originalAudit?.employeeId);
    const stored = reportSnapshotAudit.parse(creation.details);
    if (isDeepStrictEqual(stored, expected)) continue;
    requireOriginalFixture(previousEvidence(stored, expected));
    updates.push({ id, employeeId: creation.employeeId, expected, period: {
      fromDate: formatDatabaseDate(report.fromDate), toDate: formatDatabaseDate(report.toDate),
    } });
  }
  return { ids, updates };
}

export function confirmDemoRevenue(client: PrismaClient, apply: boolean) {
  return client.$transaction(async (tx) => {
    if (apply)
      await tx.$queryRaw`SELECT \`key\` FROM system_settings WHERE \`key\` = ${DEMO_MARKER} FOR UPDATE`;
    const marker = await tx.systemSetting.findUnique({ where: { key: DEMO_MARKER } });
    if (!marker) throw new Error("Demo seed marker was not found.");
    const { referenceDate } = seedMarker.parse(JSON.parse(marker.value));
    const fixture = buildDemoData(referenceDate);
    validateDemoData(fixture);

    const { ids, updates } = await reportsToConfirm(tx, fixture);
    const refundAudits = await verifyRefundAudits(tx, fixture);
    const result = { referenceDate, reportIds: ids, refundAudits: refundAudits.size };
    if (!updates.length && !refundAudits.size) return { ...result, state: "unchanged" as const };
    for (const { period, expected } of updates) {
      const groups = await periodRevenueGroups(tx, period, refundAudits);
      requireOriginalFixture(groups.every(({ code, canConfirm, digest }) =>
        canConfirm && expected.revenueEvidence!.find((line) => line.code === code)?.revenueDigest === digest));
    }
    if (!apply) return { ...result, state: "ready" as const };

    for (const [id, details] of refundAudits)
      await tx.auditLog.update({ where: { id }, data: { details } });
    for (const { id, employeeId, expected } of updates) {
      await tx.auditLog.create({ data: {
        action: "REPORT_CREATED", entityType: "ProfitReport", entityKey: { id },
        employeeId, details: expected,
      } });
    }
    return { ...result, state: "upgraded" as const };
  }, { isolationLevel: apply ? "Serializable" : "RepeatableRead", timeout: 60_000 });
}
