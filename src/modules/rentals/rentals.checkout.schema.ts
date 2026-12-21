import { z } from "zod";

const money = z.int().min(0);
const minutes = z.int().min(0);

/**
 * Informative checkout breakdown for one active rental at server time. `actualMinutes`
 * and `billableMinutes` describe this rental; `roomCharge` also includes earlier
 * charges on the reused open order. `total = roomCharge + itemsAmount`.
 */
export const checkoutPreviewDto = z.object({
  at: z.iso.datetime(),
  actualMinutes: minutes,
  billableMinutes: minutes,
  roomCharge: money,
  itemsAmount: money,
  total: money,
});

export type CheckoutPreviewDto = z.infer<typeof checkoutPreviewDto>;
