import { bookingCode } from "./utils/booking-identity.ts";
import { arrivedGuestCount, cancellationBlock, effectiveBookingStatus, holdsPlaces } from "./event-reservations.policy.ts";
import type { BookingRow } from "./event-reservations.repository.ts";

export function bookingView(row: BookingRow, now: Date, staff = false, cancelledByEvent = false) {
  const { program, cancellationDeadline, surchargePerPerson } = row.specialEvent;
  const arrived = arrivedGuestCount(row);
  const status = effectiveBookingStatus(row, program, now, arrived);
  const reason = cancellationBlock(status, Boolean(row.eventAttendance?.eventCheckIns.length), cancellationDeadline, now, staff);
  return {
    bookingCode: bookingCode(row.id),
    program: {
      id: program.id,
      name: program.name,
      startsAt: program.startsAt.toISOString(),
      endsAt: program.endsAt.toISOString(),
    },
    channel: row.channel,
    status,
    guestCount: row.guestCount,
    arrivedGuestCount: arrived,
    heldGuestCount: holdsPlaces(status) ? Math.max(0, row.guestCount - arrived) : 0,
    surchargePerPerson,
    holdUntil: row.holdUntil.toISOString(),
    cancellationDeadline: cancellationDeadline.toISOString(),
    createdAt: row.createdAt.toISOString(),
    cancelledByEvent,
    canCancel: reason === null,
    cancellationReason: reason,
  };
}

export function staffBookingView(row: BookingRow, now: Date, cancelledByEvent = false) {
  return {
    ...bookingView(row, now, true, cancelledByEvent),
    bookingId: row.id,
    contactName: row.contactName,
    email: row.email,
    phone: row.phone,
    notes: row.notes,
  };
}
