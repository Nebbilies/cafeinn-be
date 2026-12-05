import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { VIETNAM_OFFSET } from "../../src/common/constants/time.constants.ts";
import { calendarDate } from "../../src/common/schemas/calendar-date.schema.ts";
import { formatDatabaseDate } from "../../src/common/utils/calendar-date.ts";
import type { Transaction } from "../../src/database/transaction.ts";
import type { PrismaClient } from "../../src/generated/prisma/client.ts";
import { reportSnapshotAudit } from "../../src/modules/profit-reports/profit-reports.schema.ts";
import { buildDemoData, DEMO_MARKER, DEMO_VERSION } from "./demo-data.ts";
import type { DemoData } from "./data-types.ts";
import { assertLegacyProfitSnapshot } from "./legacy-profit-snapshot.ts";
import { validateDemoData } from "./validate-data.ts";

const seedMarker = z.object({
  version: z.literal(DEMO_VERSION),
  referenceDate: calendarDate,
  orders: z.literal(150),
});

const byId = <T extends { id: number }>(rows: T[]) =>
  rows.toSorted((a, b) => a.id - b.id);
const lineKey = <T extends { reportId: number; id: string }>(rows: T[]) =>
  rows.toSorted((a, b) => a.reportId - b.reportId || a.id.localeCompare(b.id));

async function requireOriginalSources(tx: Transaction, fixture: DemoData) {
  const from = fixture.profitReport[2].fromDate;
  const to = fixture.profitReport[1].toDate;
  const start = new Date(
    `${formatDatabaseDate(from)}T00:00:00${VIETNAM_OFFSET}`,
  );
  const end = new Date(`${formatDatabaseDate(to)}T00:00:00${VIETNAM_OFFSET}`);
  end.setUTCDate(end.getUTCDate() + 1);
  const inPeriod = (date: Date) => date >= start && date < end;

  const expenses = await tx.expenseEntry.findMany({
    where: { occurredOn: { gte: from, lte: to } },
  });
  const expectedExpenses = fixture.expenseEntry.map((row) => ({
    ...row,
    sourceCode: null,
    revision: 1,
    voidedAt: null,
  }));
  const surcharges = await tx.eventSurcharge.findMany({
    where: { checkIn: { createdAt: { gte: start, lt: end } } },
  });
  const checkIns = await tx.eventCheckIn.findMany({
    where: { createdAt: { gte: start, lt: end } },
  });
  const rentals = await tx.roomRental.findMany({
    where: { checkedOutAt: { gte: start, lt: end } },
  });
  const expectedRentals = fixture.roomRental.filter(
    ({ checkedOutAt }) => checkedOutAt && inPeriod(checkedOutAt),
  );
  if (
    !isDeepStrictEqual(byId(expenses), byId(expectedExpenses)) ||
    !isDeepStrictEqual(byId(surcharges), byId(fixture.eventSurcharge)) ||
    !isDeepStrictEqual(byId(checkIns), byId(fixture.eventCheckIn)) ||
    !isDeepStrictEqual(byId(rentals), byId(expectedRentals))
  ) {
    throw new Error(
      "Demo source records differ from the original fixture. Upgrade aborted.",
    );
  }
}

export function upgradeDemoProfitReports(client: PrismaClient, apply: boolean) {
  return client.$transaction(
    async (tx) => {
      if (apply)
        await tx.$queryRaw`SELECT \`key\` FROM system_settings WHERE \`key\` = ${DEMO_MARKER} FOR UPDATE`;
      const marker = await tx.systemSetting.findUnique({
        where: { key: DEMO_MARKER },
      });
      if (!marker) throw new Error("Demo seed marker was not found.");
      const { referenceDate } = seedMarker.parse(JSON.parse(marker.value));
      const legacy = buildDemoData(referenceDate, "legacy");
      assertLegacyProfitSnapshot(legacy, referenceDate);
      const originalCreations = legacy.auditLog.filter(
        ({ action, entityType }) =>
          action === "REPORT_CREATED" && entityType === "ProfitReport",
      );
      const ids = legacy.profitReport.map(({ id }) => id);
      const reports = await tx.profitReport.findMany({
        where: { id: { in: ids } },
      });
      const creationLogs = await tx.auditLog.findMany({
        where: {
          action: "REPORT_CREATED",
          entityType: "ProfitReport",
          OR: ids.map((id) => ({ entityKey: { path: "$.id", equals: id } })),
        },
        select: {
          entityKey: true,
          details: true,
          createdAt: true,
          employeeId: true,
        },
        orderBy: { id: "desc" },
      });
      const latestLogs = ids.map((id) =>
        creationLogs.find(({ entityKey }) =>
          isDeepStrictEqual(entityKey, { id }),
        ),
      );
      const upgraded = latestLogs.map(
        (row) => reportSnapshotAudit.safeParse(row?.details).success,
      );
      const samePeriods =
        reports.length === ids.length &&
        reports.every((row) =>
          legacy.profitReport.some(
            (expected) =>
              expected.id === row.id &&
              expected.version === row.version &&
              expected.fromDate.getTime() === row.fromDate.getTime() &&
              expected.toDate.getTime() === row.toDate.getTime(),
          ),
        );
      if (samePeriods && upgraded.every(Boolean))
        return { referenceDate, reportIds: ids, state: "unchanged" as const };

      const lines = await tx.profitReportLine.findMany({
        where: { reportId: { in: ids } },
      });
      if (
        !isDeepStrictEqual(byId(reports), byId(legacy.profitReport)) ||
        !isDeepStrictEqual(lineKey(lines), lineKey(legacy.profitReportLine)) ||
        latestLogs.some(
          (row, i) =>
            !row ||
            row.employeeId !== originalCreations[i].employeeId ||
            !isDeepStrictEqual(row.details, originalCreations[i].details) ||
            row.createdAt.getTime() !==
              originalCreations[i].createdAt.getTime(),
        )
      ) {
        throw new Error(
          "Demo reports differ from the original fixture. Upgrade aborted.",
        );
      }
      await requireOriginalSources(tx, legacy);
      const replacement = buildDemoData(referenceDate, "upgrade");
      validateDemoData(replacement);
      if (!apply)
        return { referenceDate, reportIds: ids, state: "ready" as const };

      for (const {
        id,
        status,
        dataCompleteness,
        reviewerId,
        checkedAt,
        notes,
      } of replacement.profitReport) {
        await tx.profitReport.update({
          where: { id },
          data: { status, dataCompleteness, reviewerId, checkedAt, notes },
        });
        for (const {
          id: code,
          amount,
          dataStatus,
          notes: lineNotes,
        } of replacement.profitReportLine.filter(
          (row) => row.reportId === id,
        )) {
          await tx.profitReportLine.update({
            where: { reportId_id: { reportId: id, id: code } },
            data: { amount, dataStatus, notes: lineNotes },
          });
        }
        const creation = replacement.auditLog.find(
          (row) =>
            row.action === "REPORT_CREATED" &&
            isDeepStrictEqual(row.entityKey, { id }),
        )!;
        const snapshot = reportSnapshotAudit.parse(creation.details);
        const originalCreation = latestLogs.find((row) =>
          isDeepStrictEqual(row?.entityKey, { id }),
        )!;
        await tx.auditLog.create({
          data: {
            action: "REPORT_CREATED",
            employeeId: originalCreation.employeeId,
            entityType: "ProfitReport",
            entityKey: { id },
            details: snapshot,
          },
        });
      }
      return { referenceDate, reportIds: ids, state: "upgraded" as const };
    },
    {
      isolationLevel: apply ? "Serializable" : "RepeatableRead",
      timeout: 60_000,
    },
  );
}
