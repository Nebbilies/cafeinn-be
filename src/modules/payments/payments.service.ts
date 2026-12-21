import { ApiError } from "../../common/api-error.ts";
import { transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import { PAYMENTS_MANAGE_PERMISSION } from "./payments.constants.ts";
import { findOrderPaymentSources } from "./payments.repository.ts";
import type { PaymentSourcesDto } from "./payments.schema.ts";
import { summarizePaymentSources } from "./payments.summary.ts";

/**
 * Read one order's per-source payable breakdown from a single RepeatableRead
 * snapshot so source totals and confirmed allocations never disagree.
 */
export function readOrderPaymentSources(
  token: string,
  orderId: number,
): Promise<PaymentSourcesDto> {
  return transaction(async (tx) => {
    await authorize(tx, token, PAYMENTS_MANAGE_PERMISSION);
    const record = await findOrderPaymentSources(tx, orderId);
    if (record === null) throw new ApiError(404, "ORDER_NOT_FOUND");
    return summarizePaymentSources(record);
  }, "RepeatableRead");
}
