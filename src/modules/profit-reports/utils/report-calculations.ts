import type { ReportLineCode } from "../../../generated/prisma/enums.ts";
import { OPERATING_COST_CODES } from "../constants/profit-reports.constants.ts";

export function calculateProfit(
  lines: readonly { code: ReportLineCode; amount: number | null }[],
) {
  const amounts = new Map(lines.map(({ code, amount }) => [code, amount]));
  function sum(codes: readonly ReportLineCode[]) {
    let result = 0;
    for (const code of codes) {
      const value = amounts.get(code);
      if (value == null) return null;
      result += value;
    }
    return result;
  }

  const revenue = sum(["A", "B", "C"]);
  const reductions = sum(["D"]);
  const costOfGoods = sum(["F"]);
  const E =
    revenue === null || reductions === null ? null : revenue - reductions;
  const G = E === null || costOfGoods === null ? null : E - costOfGoods;
  const H = sum(OPERATING_COST_CODES);
  const I = G === null || H === null ? null : G - H;
  const J = I === null || E === null || E === 0 ? null : (I / E) * 100;
  let outcome: "PROFIT" | "LOSS" | "BREAK_EVEN" | null = null;
  if (I !== null) {
    if (I > 0) outcome = "PROFIT";
    else outcome = I < 0 ? "LOSS" : "BREAK_EVEN";
  }
  return { E, G, H, I, J, outcome } as const;
}
