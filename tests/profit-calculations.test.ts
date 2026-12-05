import assert from "node:assert/strict";
import test from "node:test";
import {
  createExpenseSchema,
  type ExpenseDto,
} from "../src/modules/expenses/expenses.schema.ts";
import { expenseRecognitionDate } from "../src/modules/expenses/utils/expense-dates.ts";
import { REPORT_LINE_CODES } from "../src/modules/profit-reports/constants/profit-reports.constants.ts";
import { calculateProfit } from "../src/modules/profit-reports/utils/report-calculations.ts";
import {
  expenseGroups,
  expenseReportLines,
} from "../src/modules/profit-reports/utils/expense-confirmation.ts";
import { reportCsv } from "../src/modules/profit-reports/utils/report-csv.ts";
import { PROFIT_SCOPE } from "../src/modules/profit-reports/constants/profit-reports.constants.ts";

test("expense allocations use the end of the period or the end of the late statement receipt month", () => {
  assert.equal(
    expenseRecognitionDate("2026-11-30", "2026-12-02"),
    "2026-12-31",
  );
  assert.equal(
    expenseRecognitionDate("2026-11-30", "2026-11-20"),
    "2026-11-30",
  );
  assert.equal(expenseRecognitionDate("2026-11-12", null), "2026-11-12");
  assert.equal(
    expenseRecognitionDate("2023-12-31", "2024-02-02"),
    "2024-02-29",
  );
});

test("expense validation requires expense evidence and rejects invalid monthly periods", () => {
  const input = {
    sourceCode: "  utility/123  ",
    category: "H4",
    amount: 500_000,
    description: "Electricity",
    allocationEndsOn: "2026-11-30",
    monthlyStatementReceivedOn: "2026-12-02",
    allocationBasis: "November electricity bill",
  };
  assert.equal(createExpenseSchema.parse(input).sourceCode, "UTILITY/123");
  for (const changes of [
    { allocationEndsOn: "2026-11-29" },
    { allocationEndsOn: "2026-02-29" },
    { allocationBasis: null },
    { allocationBasis: "" },
    { amount: 0 },
    { amount: 2.5 },
    { sourceCode: "A B" },
    { occurredOn: "2026-11-30" },
  ])
    assert.equal(
      createExpenseSchema.safeParse({ ...input, ...changes }).success,
      false,
    );
});

test("BM28 retains signed values, missing inputs and undefined margin", () => {
  const lines = REPORT_LINE_CODES.map((code) => ({
    code,
    amount: 0 as number | null,
  }));
  assert.deepEqual(calculateProfit(lines), {
    E: 0,
    G: 0,
    H: 0,
    I: 0,
    J: null,
    outcome: "BREAK_EVEN",
  });
  const amounts = {
    A: 600_000,
    B: 200_000,
    C: 200_000,
    D: 100_000,
    F: 450_000,
    H1: 540_000,
  };
  const populated = lines.map((line) => ({
    ...line,
    amount: amounts[line.code as keyof typeof amounts] ?? 0,
  }));
  assert.deepEqual(calculateProfit(populated), {
    E: 900_000,
    G: 450_000,
    H: 540_000,
    I: -90_000,
    J: -10,
    outcome: "LOSS",
  });
  const missingExpense = populated.map((line) =>
    line.code === "F" ? { ...line, amount: null } : line,
  );
  assert.deepEqual(calculateProfit(missingExpense), {
    E: 900_000,
    G: null,
    H: 540_000,
    I: null,
    J: null,
    outcome: null,
  });
  assert.equal(
    calculateProfit(
      lines.map((line) =>
        line.code === "D" ? { ...line, amount: 50_000 } : line,
      ),
    ).E,
    -50_000,
  );
});

test("expense confirmation applies to an exact period and revision", () => {
  const period = { fromDate: "2026-12-01", toDate: "2026-12-31" };
  const expense: ExpenseDto = {
    id: 3,
    revision: 1,
    sourceCode: "UTILITY/123",
    category: "H4",
    amount: 1000,
    occurredOn: "2026-12-31",
    allocationEndsOn: "2026-11-30",
    monthlyStatementReceivedOn: "2026-12-02",
    allocationBasis: "November bill",
    documentNumber: null,
    description: "Electricity",
    voidedAt: null,
    createdAt: "2026-12-02T02:00:00.000Z",
    updatedAt: "2026-12-02T02:00:00.000Z",
  };
  const groups = expenseGroups(period, [expense]);
  const confirmations = groups
    .filter(({ code }) => code === "H4" || code === "H5")
    .map(({ code, digest }) => ({ code, digest, note: "Reviewed" }));
  const lines = expenseReportLines(groups, confirmations, 1);
  assert.equal(lines.find(({ id }) => id === "H4")?.amount, 1000);
  assert.equal(lines.find(({ id }) => id === "H5")?.dataStatus, "NO_ACTIVITY");
  assert.equal(lines.find(({ id }) => id === "F")?.amount, null);
  assert.throws(
    () =>
      expenseReportLines(
        expenseGroups(period, [{ ...expense, revision: 2 }]),
        confirmations,
        1,
      ),
    /REPORT_EXPENSES_CHANGED/,
  );
  assert.throws(
    () =>
      expenseReportLines(
        expenseGroups({ ...period, fromDate: "2026-12-02" }, [expense]),
        confirmations,
        1,
      ),
    /REPORT_EXPENSES_CHANGED/,
  );
});

test("CSV keeps missing values blank, zeros numeric and user notes inert", () => {
  const lines = [
    {
      code: "F" as const,
      amount: null,
      dataStatus: "MISSING_DATA" as const,
      notes: '=HYPERLINK("test")',
      expenseEvidence: null,
    },
    {
      code: "H1" as const,
      amount: 0,
      dataStatus: "NO_ACTIVITY" as const,
      notes: null,
      expenseEvidence: null,
    },
  ];
  const csv = reportCsv({
    id: 3,
    version: 1,
    fromDate: "2026-12-01",
    toDate: "2026-12-31",
    currency: "VND",
    status: "PROVISIONAL",
    dataCompleteness: "MISSING_DATA",
    createdAt: "2026-12-05T00:00:00.000Z",
    checkedAt: null,
    reviewerId: null,
    createdById: 1,
    notes: null,
    lines,
    totals: calculateProfit(lines),
    scope: PROFIT_SCOPE,
  });
  assert.match(csv, /"F",,,"MISSING_DATA","'=HYPERLINK\(""test""\)"/);
  assert.match(csv, /"H1",0,,"NO_ACTIVITY"/);
});
