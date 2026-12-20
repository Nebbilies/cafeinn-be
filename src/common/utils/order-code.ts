import { ORDER_CODE_MIN_DIGITS, ORDER_CODE_PREFIX } from "../constants/order-code.constants.ts";

/** Public order code used by POS and the preparation queue. */
export function formatOrderCode(orderId: number): string {
  return ORDER_CODE_PREFIX + String(orderId).padStart(ORDER_CODE_MIN_DIGITS, "0");
}
