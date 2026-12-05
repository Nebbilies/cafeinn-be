import { CSV_FORMULA_PREFIX } from "../constants/profit-reports.constants.ts";
import type { ProfitReportDto } from "../profit-reports.schema.ts";

function csvCell(value: string | number | null) {
  if (value === null) return "";
  if (typeof value === "number") return String(value);
  const safe = CSV_FORMULA_PREFIX.test(value) ? `'${value}` : value;
  return `"${safe.replaceAll('"', '""')}"`;
}

export function reportCsv(report: ProfitReportDto) {
  const header = [
    "report_id",
    "version",
    "from_date",
    "to_date",
    "report_status",
    "currency",
    "line",
    "amount_vnd",
    "margin_percent",
    "data_status",
    "notes",
  ];
  const identity = [
    report.id,
    report.version,
    report.fromDate,
    report.toDate,
    report.status,
    report.currency,
  ];
  const rows = report.lines.map((line) => [
    ...identity,
    line.code,
    line.amount,
    null,
    line.dataStatus,
    line.notes,
  ]);
  for (const code of ["E", "G", "H", "I"] as const) {
    const amount = report.totals[code];
    rows.push([
      ...identity,
      code,
      amount,
      null,
      amount === null ? "MISSING_DATA" : "AVAILABLE",
      null,
    ]);
  }
  const marginValueStatus =
    report.totals.J === null ? "UNDEFINED" : "AVAILABLE";
  const marginStatus =
    report.totals.E === null || report.totals.I === null
      ? "MISSING_DATA"
      : marginValueStatus;
  rows.push([...identity, "J", null, report.totals.J, marginStatus, null]);
  rows.push([...identity, "SCOPE", null, null, null, report.scope]);
  return (
    [header, ...rows].map((row) => row.map(csvCell).join(",")).join("\r\n") +
    "\r\n"
  );
}
