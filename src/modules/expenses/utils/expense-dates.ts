import { monthEnd } from "../../../common/utils/calendar-date.ts";

export function expenseRecognitionDate(
  allocationEndsOn: string,
  monthlyStatementReceivedOn: string | null,
) {
  return monthlyStatementReceivedOn &&
    monthlyStatementReceivedOn > allocationEndsOn
    ? monthEnd(monthlyStatementReceivedOn)
    : allocationEndsOn;
}
