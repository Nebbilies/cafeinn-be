import { ApiError } from "../../../common/api-error.ts";
import { MAX_UNSIGNED_INT } from "../../../common/constants/database-limits.constants.ts";

export function surchargeAmount(unitPrice: number, guestCount: number) {
  const amount = unitPrice * guestCount;
  if (amount > MAX_UNSIGNED_INT)
    throw new ApiError(422, "EVENT_SURCHARGE_OUT_OF_RANGE");
  return amount;
}
