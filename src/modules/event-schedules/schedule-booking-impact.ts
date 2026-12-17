import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { Prisma } from "../../generated/prisma/client.ts";
import { findEventSeatUsage } from "../programs/programs.public.ts";

/** Publication callers hold the program lock shared with admission. */
export async function assertPublicationCapacity(tx: Transaction, programId: number, capacity: number, now: Date) {
  const arrived = (await findEventSeatUsage(tx, [programId], now)).get(programId)?.arrived ?? 0;
  if (capacity < arrived)
    throw new ApiError(409, "EVENT_CAPACITY_BELOW_ARRIVALS", `Capacity must accommodate the ${arrived} guests already admitted.`);
}

function activeBookingHolds(now: Date): Prisma.EventBookingWhereInput {
  return { status: { in: ["HELD", "PARTIALLY_ARRIVED"] }, holdUntil: { gt: now } };
}

function unadmittedBookings(tx: Transaction, programId: number, now: Date) {
  return tx.eventBooking.findMany({
    where: { specialEventId: programId, ...activeBookingHolds(now) },
    include: { eventAttendance: { include: { eventCheckIns: { select: { guestCount: true } } } } },
  });
}

/** Lifecycle callers hold the same Program lock used by booking and admission writers. */
export async function affectedGuestEmails(tx: Transaction, programId: number, now = new Date()) {
  const bookings = await tx.eventBooking.findMany({
    where: {
      specialEventId: programId,
      OR: [
        activeBookingHolds(now),
        { status: "ARRIVED" },
      ],
    },
    select: { email: true },
  });
  return bookings.flatMap(({ email }) => email ? [email] : []);
}

export async function cancelUnadmitted(
  tx: Transaction, programId: number, employeeId: number, reason: "EVENT_CANCELLED" | "PROGRAM_UPDATED",
  now = new Date(),
) {
  const emails: string[] = [];
  for (const booking of await unadmittedBookings(tx, programId, now)) {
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
