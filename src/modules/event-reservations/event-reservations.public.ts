import { ApiError } from "../../common/api-error.ts";
import { normalizePhone } from "../../common/utils/phone.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { Program } from "../../generated/prisma/client.ts";
import { arrivedGuestCount, effectiveBookingStatus, holdsPlaces } from "./event-reservations.policy.ts";
import { findBooking, findBookingsByPhone } from "./event-reservations.repository.ts";
import { bookingId, normalizeEmail } from "./utils/booking-identity.ts";

export { bookingEmail } from "./event-reservations.schema.ts";
export { bookingCode, bookingId } from "./utils/booking-identity.ts";
export { bookingCodeInput, bookingPhone } from "./utils/booking-validation.ts";

type AdmissionProgram = Pick<Program, "id" | "status" | "endsAt">;

type BookingAdmissionContact = { type: "PHONE" | "EMAIL"; value: string };

export function normalizeBookingContact({ type, value }: BookingAdmissionContact) {
  return type === "PHONE" ? normalizePhone(value) : normalizeEmail(value);
}

export async function bookingAdmissionState(
  tx: Transaction,
  program: AdmissionProgram,
  reference: { bookingCode: string; bookingContact: BookingAdmissionContact },
  now: Date,
) {
  const booking = await findBooking(tx, bookingId(reference.bookingCode));
  if (booking?.specialEventId !== program.id) throw new ApiError(404, "EVENT_BOOKING_NOT_FOUND");
  const contact = normalizeBookingContact(reference.bookingContact);
  const registered = reference.bookingContact.type === "PHONE"
    ? normalizePhone(booking.phone)
    : normalizeEmail(booking.email);
  if (contact === null || contact !== registered) throw new ApiError(422, "BOOKING_CONTACT_MISMATCH");
  const arrived = arrivedGuestCount(booking);
  const status = effectiveBookingStatus(booking, program, now, arrived);
  return {
    id: booking.id, status, arrived,
    held: holdsPlaces(status) ? Math.max(0, booking.guestCount - arrived) : 0,
  };
}

export async function bookingPhoneMatches(tx: Transaction, program: AdmissionProgram, phone: string, now: Date) {
  const matches = await findBookingsByPhone(tx, program.id, phone);
  return {
    matched: matches.length > 0,
    hasActiveHold: matches.some((booking) =>
      holdsPlaces(effectiveBookingStatus(booking, program, now, arrivedGuestCount(booking)))),
  };
}
