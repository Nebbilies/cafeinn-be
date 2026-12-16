import { createHash } from "node:crypto";
import { ApiError } from "../../common/api-error.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { EventBookingStatus } from "../../generated/prisma/enums.ts";
import {
  bookingAllowedFor, hasPublishedProgramVersion, holdUntil, lockProgramContext, requireProgramArea, requireProgramExists,
} from "../programs/programs.public.ts";
import { ACTIVE_HOLD_STATES } from "./constants/event-reservations.constants.ts";

type Program = Awaited<ReturnType<typeof requireProgramExists>>;
type BookingFacts = {
  status: EventBookingStatus;
  guestCount: number;
  holdUntil: Date;
  eventAttendance: { eventCheckIns: { guestCount: number }[] } | null;
};

export function arrivedGuestCount({ eventAttendance }: Pick<BookingFacts, "eventAttendance">) {
  return eventAttendance?.eventCheckIns.reduce((sum, { guestCount }) => sum + guestCount, 0) ?? 0;
}

export function holdsPlaces(status: EventBookingStatus) {
  return ACTIVE_HOLD_STATES.some((heldStatus) => heldStatus === status);
}

export function effectiveBookingStatus(
  booking: BookingFacts,
  { status, endsAt }: Pick<Program, "status" | "endsAt">,
  now: Date,
  arrived: number,
): EventBookingStatus {
  if (!holdsPlaces(booking.status) && booking.status !== "HOLD_EXPIRED") return booking.status;
  if (arrived >= booking.guestCount) return "ARRIVED";
  if (!booking.eventAttendance?.eventCheckIns.length && status === "PUBLISHED" && endsAt <= now) return "NO_SHOW";
  if (booking.holdUntil <= now || booking.status === "HOLD_EXPIRED") return "HOLD_EXPIRED";
  return arrived > 0 ? "PARTIALLY_ARRIVED" : "HELD";
}

export function cancellationBlock(
  status: EventBookingStatus,
  hasCheckIn: boolean,
  cancellationDeadline: Date,
  now: Date,
  staff: boolean,
) {
  if (status === "CANCELLED") return "BOOKING_ALREADY_CANCELLED";
  if (hasCheckIn || status === "ARRIVED" || status === "PARTIALLY_ARRIVED") return "BOOKING_ALREADY_CHECKED_IN";
  if (status !== "HELD") return "BOOKING_HOLD_UNAVAILABLE";
  if (!staff && cancellationDeadline <= now) return "BOOKING_CANCELLATION_CLOSED";
  return null;
}

function eventNotFound() {
  return new ApiError(404, "EVENT_BOOKING_EVENT_NOT_FOUND");
}

export async function publishedBookingProgram(tx: Transaction, programId: number, mode: "READ" | "WRITE") {
  const loadProgram = mode === "WRITE" ? lockProgramContext : requireProgramExists;
  const program = await loadProgram(tx, programId).catch((error: unknown) => {
    if (error instanceof ApiError && error.code === "PROGRAM_NOT_FOUND") throw eventNotFound();
    throw error;
  });
  const special = program.specialEvent;
  if (program.kind !== "SPECIAL" || program.status === "DRAFT" || !special ||
      !(await hasPublishedProgramVersion(tx, program.id, program.publishedScheduleVersionId))) {
    throw eventNotFound();
  }
  return { ...program, specialEvent: special };
}

export async function offeredBookingTerms(tx: Transaction, program: Awaited<ReturnType<typeof publishedBookingProgram>>, now: Date) {
  const special = program.specialEvent;
  if (!bookingAllowedFor(program, now)) throw new ApiError(409, "EVENT_REGISTRATION_CLOSED");
  await requireProgramArea(tx, program.areaId);

  const terms = {
    programId: program.id,
    name: program.name,
    areaId: program.areaId,
    startsAt: program.startsAt.toISOString(),
    endsAt: program.endsAt.toISOString(),
    capacityLimit: special.capacityLimit,
    surchargePerPerson: special.surchargePerPerson,
    registrationDeadline: special.registrationDeadline.toISOString(),
    cancellationDeadline: special.cancellationDeadline.toISOString(),
    holdUntil: holdUntil(program.startsAt, program.endsAt, special.holdMinutes).toISOString(),
  };
  return { ...terms, termsToken: createHash("sha256").update(JSON.stringify(terms)).digest("hex") };
}

export type BookingTerms = Awaited<ReturnType<typeof offeredBookingTerms>>;

export class BookingTermsChanged extends ApiError {
  readonly currentTerms: BookingTerms;

  constructor(currentTerms: BookingTerms) {
    super(409, "EVENT_BOOKING_TERMS_CHANGED", "Review the updated terms before confirming.");
    this.currentTerms = currentTerms;
  }
}
