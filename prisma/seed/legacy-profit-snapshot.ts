import { isDeepStrictEqual } from "node:util";
import { toDatabaseDate } from "../../src/common/utils/calendar-date.ts";
import type { DemoData } from "./data-types.ts";
import originalSnapshot from "./legacy-profit-snapshot.json" with { type: "json" };

function relativeRows(rows: readonly object[], referenceTime: number) {
  return rows.map((row) =>
    Object.fromEntries(
      Object.entries(row).map(([field, value]) => [
        field,
        relativeValue(value, referenceTime),
      ]),
    ),
  );
}

function relativeValue(value: unknown, referenceTime: number) {
  if (value instanceof Date) return value.getTime() - referenceTime;
  if (typeof value === "bigint") return String(value);
  return value;
}

export function assertLegacyProfitSnapshot(
  data: DemoData,
  referenceDate: string,
) {
  // Captured from the pre-BL-065 seed at 5b132b2 with reference date 2026-11-24.
  // Date fields are milliseconds relative to the reference date at midnight UTC.
  const referenceTime = toDatabaseDate(referenceDate).getTime();
  const creation = data.auditLog.filter(
    ({ action, entityType }) =>
      action === "REPORT_CREATED" && entityType === "ProfitReport",
  );
  const snapshot = {
    reports: relativeRows(data.profitReport, referenceTime),
    lines: relativeRows(data.profitReportLine, referenceTime),
    creation: relativeRows(creation, referenceTime),
  };
  if (!isDeepStrictEqual(snapshot, originalSnapshot)) {
    throw new Error(
      "Legacy profit report builder differs from the captured original seed.",
    );
  }
}
