import { audit } from "../../common/audit/audit.ts";
import type { Transaction } from "../../database/transaction.ts";

function unadmittedBookings(tx: Transaction, programId: number) {
  return tx.eventBooking.findMany({
    where: { specialEventId: programId, status: { in: ["HELD", "PARTIALLY_ARRIVED"] } },
    include: { eventAttendance: { include: { eventCheckIns: { select: { guestCount: true } } } } },
  });
}

/** Lifecycle callers hold the same Program lock used by booking and admission writers. */
export async function affectedGuestEmails(tx: Transaction, programId: number) {
  const bookings = await tx.eventBooking.findMany({
    where: { specialEventId: programId, status: { in: ["HELD", "PARTIALLY_ARRIVED", "ARRIVED"] } },
    select: { email: true },
  });
  return bookings.flatMap(({ email }) => email ? [email] : []);
}

export async function cancelUnadmitted(
  tx: Transaction, programId: number, employeeId: number, reason: "EVENT_CANCELLED" | "PROGRAM_UPDATED",
) {
  const emails: string[] = [];
  for (const booking of await unadmittedBookings(tx, programId)) {
    const arrived = booking.eventAttendance?.eventCheckIns.reduce((sum, visit) => sum + visit.guestCount, 0) ?? 0;
    if (arrived >= booking.guestCount) continue;
    await tx.eventBooking.update({ where: { id: booking.id }, data: { status: "CANCELLED" } });
    await audit(tx, {
      employeeId, action: "BOOKING_CANCELLED", entityType: "EventBooking", entityKey: { id: booking.id },
      details: { programId, reason, admittedGuestCount: arrived, cancelledGuestCount: booking.guestCount - arrived },
    });
    if (booking.email) emails.push(booking.email);
  }
  return emails;
}
