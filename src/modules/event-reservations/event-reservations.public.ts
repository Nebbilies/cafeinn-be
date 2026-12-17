import { ApiError } from "../../common/api-error.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { Program } from "../../generated/prisma/client.ts";
import { arrivedGuestCount, effectiveBookingStatus, holdsPlaces } from "./event-reservations.policy.ts";
import { findBooking, findBookingsByPhone } from "./event-reservations.repository.ts";
import { bookingId } from "./utils/booking-identity.ts";

type AdmissionProgram = Pick<Program, "id" | "status" | "endsAt">;

export async function bookingAdmissionState(tx: Transaction, program: AdmissionProgram, code: string, now: Date) {
  const booking = await findBooking(tx, bookingId(code));
  if (booking?.specialEventId !== program.id) throw new ApiError(404, "EVENT_BOOKING_NOT_FOUND");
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
