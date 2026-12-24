import { z } from "zod";
import { MAX_UNSIGNED_INT } from "../../common/constants/database-limits.constants.ts";
import {
  paginatedResponse,
  paginationQuery,
} from "../../common/pagination.ts";
import { resourceIdValue } from "../../common/schemas/resource-id.schema.ts";
import { positiveIntId } from "../../common/schemas/positive-int-id.schema.ts";
import {
  MAX_CHARGE_ADJUSTMENT_APPROVAL_BASIS_LENGTH,
  MAX_CHARGE_ADJUSTMENT_REASON_LENGTH,
  MAX_CHARGE_ADJUSTMENT_REQUEST_KEY_LENGTH,
} from "./charge-adjustments.constants.ts";

const id = z.int().positive().max(MAX_UNSIGNED_INT);
const money = z.int().nonnegative();
const positiveMoney = z.int().positive().max(MAX_UNSIGNED_INT);
const instant = z.iso.datetime();

/** Path identifier of one charge-adjustment request. */
export const chargeAdjustmentId = positiveIntId.transform(Number);

/** Path identifier schema shared by the OpenAPI path parameter. */
export { resourceIdValue as chargeAdjustmentIdValue };

const requestKeyValue = z
  .string()
  .min(1)
  .max(MAX_CHARGE_ADJUSTMENT_REQUEST_KEY_LENGTH)
  .refine((value) => value === value.trim())
  .describe("Client request key without leading or trailing whitespace.");

/** One mandatory, trimmed explanation of the requested reduction. */
const reasonValue = z
  .string()
  .trim()
  .min(1)
  .max(MAX_CHARGE_ADJUSTMENT_REASON_LENGTH);

/** One mandatory, trimmed explanation of the review decision. */
const approvalBasisValue = z
  .string()
  .trim()
  .min(1)
  .max(MAX_CHARGE_ADJUSTMENT_APPROVAL_BASIS_LENGTH);

function targetsOneSource(input: {
  eventSurchargeId?: number;
  roomRentalId?: number;
}): boolean {
  return (
    Number(input.eventSurchargeId !== undefined) +
      Number(input.roomRentalId !== undefined) ===
    1
  );
}

export const chargeAdjustmentRequestInput = z
  .strictObject({
    eventSurchargeId: id.optional(),
    roomRentalId: id.optional(),
    reductionAmount: positiveMoney,
    reason: reasonValue,
    requestKey: requestKeyValue.optional(),
  })
  .refine(targetsOneSource, {
    path: ["eventSurchargeId"],
    message: "An adjustment must target exactly one payable source.",
  });

export const chargeAdjustmentDecisionInput = z.strictObject({
  approvalBasis: approvalBasisValue.describe(
    "Basis of the final approve or reject decision.",
  ),
});

export const chargeAdjustmentListQuery = paginationQuery.strict();

export const chargeAdjustmentSource = z.enum(["EVENT_SURCHARGE", "ROOM_RENTAL"]);
export const chargeAdjustmentStatus = z.enum([
  "PENDING_APPROVAL",
  "APPROVED",
  "REJECTED",
]);

/**
 * One adjustment request with the source it targets, the money already
 * collected on that source, and the recorded review decision.
 */
export const chargeAdjustmentOutput = z.strictObject({
  id,
  source: chargeAdjustmentSource,
  orderId: id,
  orderCode: z.string(),
  eventSurchargeId: id.nullable(),
  roomRentalId: id.nullable(),
  amount: money.describe(
    "Amount the target source currently bills. While the request is pending this is the original amount the reduction applies to.",
  ),
  collectedAmount: money.describe(
    "Confirmed collection money already allocated to the target source.",
  ),
  reductionAmount: positiveMoney,
  reason: z.string(),
  status: chargeAdjustmentStatus,
  requestedById: id,
  requestedByName: z.string(),
  reviewerId: id.nullable(),
  reviewerName: z.string().nullable(),
  approvalBasis: z.string().nullable(),
  reviewedAt: instant.nullable(),
  createdAt: instant,
  updatedAt: instant,
});

export const chargeAdjustmentCreationOutput = chargeAdjustmentOutput.extend({
  replayed: z.boolean(),
});

export const chargeAdjustmentListOutput = paginatedResponse(
  chargeAdjustmentOutput,
);

export type ChargeAdjustmentRequestInput = z.infer<
  typeof chargeAdjustmentRequestInput
>;
export type ChargeAdjustmentDecisionInput = z.infer<
  typeof chargeAdjustmentDecisionInput
>;
export type ChargeAdjustmentListQuery = z.output<
  typeof chargeAdjustmentListQuery
>;
export type ChargeAdjustmentOutput = z.infer<typeof chargeAdjustmentOutput>;
export type ChargeAdjustmentCreationOutput = z.infer<
  typeof chargeAdjustmentCreationOutput
>;
export type ChargeAdjustmentListOutput = z.infer<
  typeof chargeAdjustmentListOutput
>;
