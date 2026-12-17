import { createHash } from "node:crypto";
import { normalizePhone } from "../../../common/utils/phone.ts";
import { normalizeBookingContact } from "../../event-reservations/event-reservations.public.ts";
import type { Admission } from "../event-admissions.schema.ts";

function target(input: Admission) {
  if (input.source === "BOOKING") {
    return [
      input.bookingCode,
      input.expectedArrivedGuestCount,
      input.bookingContact.type,
      normalizeBookingContact(input.bookingContact),
      input.representativeName ?? null,
    ];
  }
  if ("attendanceId" in input) return [input.attendanceId, input.expectedArrivedGuestCount];
  return [input.contactName, normalizePhone(input.phone), input.newGuestsConfirmed];
}

export function operationFingerprint(input: Admission) {
  return createHash("sha256")
    .update(
      JSON.stringify([
        input.source,
        input.guestCount,
        input.guestConfirmed,
        input.expectedSurchargePerPerson,
        input.diningTableId ?? null,
        ...target(input),
      ]),
    )
    .digest("hex");
}
