import type { Transaction } from "../../database/transaction.ts";
import { findActiveExpensesInPeriod } from "./expenses.repository.ts";

export { lockPeriodExpenseRevisions } from "./expenses.repository.ts";

export function listPeriodExpenses(
  tx: Transaction,
  fromDate: string,
  toDate: string,
  take: number,
) {
  return findActiveExpensesInPeriod(tx, fromDate, toDate, take);
}
