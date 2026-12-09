import { formatDatabaseDate } from "../../common/utils/calendar-date.ts";
import type { ExpenseEntry } from "../../generated/prisma/client.ts";
import type { ExpenseAuditDates, ExpenseDto } from "./expenses.schema.ts";

export function expenseDto(
  row: ExpenseEntry,
  dates?: ExpenseAuditDates,
): ExpenseDto {
  return {
    ...row,
    occurredOn: formatDatabaseDate(row.occurredOn),
    allocationEndsOn: dates?.allocationEndsOn ?? null,
    monthlyStatementReceivedOn: dates?.monthlyStatementReceivedOn ?? null,
    voidedAt: row.voidedAt?.toISOString() ?? null,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}
