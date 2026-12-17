import { createHash } from "node:crypto";
import { normalizePhone } from "../../event-reservations/utils/booking-identity.ts";
import type { Admission } from "../event-admissions.schema.ts";

export function operationFingerprint(input: Admission) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.source,
        input.guestCount,
        input.guestConfirmed,
        input.expectedSurchargePerPerson,
        input.diningTableId ?? null,
        ...(input.source === "BOOKING"
          ? [input.bookingCode, input.expectedArrivedGuestCount]
          : [
              input.contactName,
              normalizePhone(input.phone),
              input.newGuestsConfirmed,
            ]),
      ]),
    )
    .digest("hex");
}
