import { createHash } from "node:crypto";
import { ApiError } from "../../../common/api-error.ts";
import { MAX_UNSIGNED_INT } from "../../../common/constants/database-limits.constants.ts";
import type { ReportLineStatus } from "../../../generated/prisma/enums.ts";
import type { ExpenseDto } from "../../expenses/expenses.schema.ts";
import { REPORT_EXPENSE_CODES } from "../constants/profit-reports.constants.ts";
import type {
  CreateReport,
  ExpenseLineEvidence,
  ReportPeriod,
} from "../profit-reports.schema.ts";

export function expenseGroups(
  { fromDate, toDate }: ReportPeriod,
  expenses: readonly ExpenseDto[],
) {
  return REPORT_EXPENSE_CODES.map((code) => {
    const entries = expenses
      .filter(({ category }) => category === code)
      .map((row) => ({
        id: row.id,
        revision: row.revision,
        sourceCode: row.sourceCode,
        amount: row.amount,
        occurredOn: row.occurredOn,
        allocationEndsOn: row.allocationEndsOn,
        monthlyStatementReceivedOn: row.monthlyStatementReceivedOn,
        documentNumber: row.documentNumber,
        allocationBasis: row.allocationBasis,
        description: row.description,
      }));
    const digest = createHash("sha256")
      .update(JSON.stringify([fromDate, toDate, code, entries]))
      .digest("hex");
    const recordedAmount = entries.reduce(
      (sum, entry) => sum + entry.amount,
      0,
    );
    const canConfirm =
      entries.every(
        ({ sourceCode, allocationEndsOn }) =>
          sourceCode !== null && allocationEndsOn !== null,
      ) && recordedAmount <= MAX_UNSIGNED_INT;
    return { code, entries, recordedAmount, digest, canConfirm };
  });
}

export function expenseReportLines(
  groups: ReturnType<typeof expenseGroups>,
  confirmations: CreateReport["expenseConfirmations"],
  actorId: number,
) {
  return groups.map((group) => {
    const confirmation = confirmations.find(({ code }) => code === group.code);
    if (confirmation && confirmation.digest !== group.digest)
      throw new ApiError(409, "REPORT_EXPENSES_CHANGED");
    if (confirmation && group.recordedAmount > MAX_UNSIGNED_INT)
      throw new ApiError(422, "REPORT_AMOUNT_OUT_OF_RANGE");
    if (confirmation && !group.canConfirm)
      throw new ApiError(409, "REPORT_EXPENSE_EVIDENCE_REQUIRED");
    const evidence: ExpenseLineEvidence = {
      entries: group.entries,
      expenseDigest: group.digest,
      confirmedById: confirmation ? actorId : null,
    };
    const confirmedStatus = group.entries.length ? "AVAILABLE" : "NO_ACTIVITY";
    const dataStatus: ReportLineStatus = confirmation
      ? confirmedStatus
      : "MISSING_DATA";
    return {
      id: group.code,
      amount: confirmation ? group.recordedAmount : null,
      dataStatus,
      notes: confirmation?.note ?? "Expense category has yet to be reconciled.",
      evidence,
    };
  });
}
