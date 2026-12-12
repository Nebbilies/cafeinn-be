import type { Program, SpecialEvent } from "../../generated/prisma/client.ts";

type BookingProgram = Pick<Program, "kind" | "status" | "startsAt" | "scheduleDisruptedAt"> & {
  specialEvent: Pick<SpecialEvent, "registrationDeadline"> | null;
};

/** Booking writers evaluate this policy after locking the current program. */
export function bookingAllowedFor(program: BookingProgram, now = new Date()) {
  return program.kind === "SPECIAL" && program.status === "PUBLISHED" &&
    !program.scheduleDisruptedAt && !!program.specialEvent &&
    program.specialEvent.registrationDeadline > now && program.startsAt > now;
}
