export const PROFIT_REPORT_AUDIT_ENTITY = "ProfitReport";
export const MAX_REPORT_EXPENSES = 500;
export const MAX_REVENUE_ROWS = 5_000;
export const MAX_REPORT_VERSION = 65_535;
export const REVENUE_CODES = ["A", "B", "C", "D"] as const;
export const OPERATING_COST_CODES = ["H1", "H2", "H3", "H4", "H5"] as const;
export const REPORT_EXPENSE_CODES = ["F", ...OPERATING_COST_CODES] as const;
export const REPORT_LINE_CODES = [
  ...REVENUE_CODES,
  ...REPORT_EXPENSE_CODES,
] as const;
export const MAX_REPORT_NOTES = 255;
export const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/;
export const CSV_FORMULA_PREFIX = /^\s*[=+@-]|^[\t\r\n]/;
export const PROFIT_SCOPE =
  "Operating profit excludes financing costs and income tax.";
export const REVENUE_DEDUCTION_ENTITY = "RevenueDeduction";
export const REVENUE_REDUCTION_KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/;
