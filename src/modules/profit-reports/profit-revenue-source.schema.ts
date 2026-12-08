import { z } from "zod";
import { MAX_UNSIGNED_INT, MAX_UNSIGNED_SMALLINT } from "../../common/constants/database-limits.constants.ts";
import { calendarDate } from "../../common/schemas/calendar-date.schema.ts";
import { resourceIdValue } from "../../common/schemas/resource-id.schema.ts";
import { REVENUE_REDUCTION_KEY_PATTERN } from "./constants/profit-reports.constants.ts";

const reductionKey = z.string().regex(REVENUE_REDUCTION_KEY_PATTERN);
const amount = z.int().min(1).max(MAX_UNSIGNED_INT);

export const numericSourceKey = z.object({ id: resourceIdValue });
export const deductionSourceKey = z.object({ id: reductionKey });
export const preparationDetails = z.object({
  quantity: z.int().min(1).max(MAX_UNSIGNED_SMALLINT),
  unitPrice: z.int().min(0).max(MAX_UNSIGNED_INT),
});
export const effectiveDeductionDate = z.object({
  effectiveOn: calendarDate,
});
export const effectiveDeductionDetails = effectiveDeductionDate.extend({
  amount,
  sourceReference: z.string().trim().min(1).max(100),
});
const refundRevenueImpact = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("EXCLUDED") }),
  z.object({ kind: z.literal("DEDUCTION"), key: reductionKey }),
]);
export const completedRefundDetails = z.object({
  transactionId: resourceIdValue,
  amount,
});
export const classifiedRefundDetails = completedRefundDetails.extend({ revenueImpact: refundRevenueImpact });
export const refundReductionKey = z.object({ revenueImpact: z.object({ key: reductionKey }) });
export type VerifiedRefundEvidence = ReadonlyMap<bigint, z.infer<typeof classifiedRefundDetails>>;
