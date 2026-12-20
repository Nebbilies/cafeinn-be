import { z } from "zod";
import { instant } from "../../common/schemas/instant.schema.ts";

export const MAX_RENTAL_EXTENSION_REASON_LENGTH = 255;

/** Body of `POST /api/v1/room-rentals/:id/extend`. */
export const roomRentalExtension = z.strictObject({
  expectedCheckoutAt: instant,
  reason: z.string().trim().max(MAX_RENTAL_EXTENSION_REASON_LENGTH).optional(),
});

export type RoomRentalExtensionInput = z.output<typeof roomRentalExtension>;
