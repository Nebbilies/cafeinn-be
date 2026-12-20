import { ApiError } from "../../common/api-error.ts";
import { audit } from "../../common/audit/audit.ts";
import { EVENTS_MANAGE_PERMISSION } from "../../common/constants/permissions.constants.ts";
import { createLogger, resolveLogLevel } from "../../common/logger.ts";
import { pageResult } from "../../common/pagination.ts";
import { transaction, type Transaction } from "../../database/transaction.ts";
import { authorize } from "../auth/auth.service.ts";
import { sendMail } from "../notifications/mail.service.ts";
import { findEventSeatUsage, lockProgramContext, requireProgramExists } from "../programs/programs.public.ts";
import { consumeBookingCode, creationProof, invalidBookingCode, issueBookingAccess } from "./event-booking-verification.service.ts";
import { normalizePhone } from "../../common/utils/phone.ts";
import { bookingId, normalizeEmail } from "./utils/booking-identity.ts";
import { sendConfirmation } from "./utils/booking-confirmation.ts";
import {
  arrivedGuestCount, BookingTermsChanged, cancellationBlock, effectiveBookingStatus, holdsPlaces,
  offeredBookingTerms, publishedBookingProgram,
} from "./event-reservations.policy.ts";
import { bookingView, staffBookingView } from "./event-reservations.presenter.ts";
import {
  activeBookingPhones, bookingsCancelledByEvent, cancelBooking, createBooking, findBooking, findBookingPage,
  latestBookingDeliveryStatuses, recordBookingDelivery, type BookingRow,
} from "./event-reservations.repository.ts";
import type { ConfirmationAttemptStatus, OnlineCreation, StaffCreation, StaffLookup } from "./event-reservations.schema.ts";
import { bookingTransaction } from "./event-reservations.transaction.ts";

type Actor = { email: string } | { token: string; programId: number; expectedSessionId: string };
type BookingInput = Omit<StaffCreation, "guestConfirmed" | "expectedSessionId">;
type Pagination = { page: number; pageSize: number };
type Program = Awaited<ReturnType<typeof publishedBookingProgram>>;
let deliveryLogger: ReturnType<typeof createLogger> | undefined;

async function sendAndRecordConfirmation(row: BookingRow, mailer: typeof sendMail, employeeId?: number) {
  const startedAt = new Date().toISOString();
  const deliveryStatus = await sendConfirmation(row, mailer);
  if (deliveryStatus !== "NO_EMAIL") {
    try {
      await transaction((tx) => recordBookingDelivery(tx, row.id, { deliveryStatus, startedAt }, employeeId));
    } catch {
      (deliveryLogger ??= createLogger(resolveLogLevel())).warn(
        { bookingId: row.id },
        "Unable to record event booking confirmation delivery.",
      );
    }
  }
  return deliveryStatus;
}

function lookupDeliveryStatus(row: BookingRow, status: ConfirmationAttemptStatus | undefined) {
  return normalizeEmail(row.email) ? status ?? null : "NO_EMAIL";
}

export function getBookingTerms(programId: number) {
  return transaction(async (tx) => {
    const program = await publishedBookingProgram(tx, programId, "READ");
    return offeredBookingTerms(tx, program, new Date());
  }, "RepeatableRead");
}

async function book(tx: Transaction, program: Program, input: BookingInput, now: Date, employeeId?: number) {
  const terms = await offeredBookingTerms(tx, program, now);
  if (input.termsToken !== terms.termsToken) throw new BookingTermsChanged(terms);
  const contact = { email: normalizeEmail(input.email), phone: normalizePhone(input.phone) };
  const candidates = await activeBookingPhones(tx, program.id, now);
  if (contact.phone && candidates.some(({ phone }) => normalizePhone(phone) === contact.phone)) {
    throw new ApiError(409, "EVENT_BOOKING_DUPLICATE");
  }

  const seats = (await findEventSeatUsage(tx, [program.id], now)).get(program.id);
  if (input.guestCount > terms.capacityLimit - (seats?.arrived ?? 0) - (seats?.held ?? 0))
    throw new ApiError(409, "EVENT_CAPACITY_EXCEEDED");

  const channel = employeeId === undefined ? "ONLINE" : "STAFF_ASSISTED";
  const booking = await createBooking(tx, {
    ...contact,
    specialEventId: program.id,
    contactName: input.contactName,
    notes: input.notes || null,
    channel,
    guestCount: input.guestCount,
    holdUntil: new Date(terms.holdUntil),
    status: "HELD",
    createdAt: now,
  });
  await audit(tx, {
    employeeId, action: "BOOKING_CREATED", entityType: "EventBooking", entityKey: { id: booking.id },
    details: {
      programId: program.id, channel, guestCount: input.guestCount,
      guestConfirmed: true, surchargePerPerson: terms.surchargePerPerson, holdUntil: terms.holdUntil,
    },
  });
  return booking;
}

export async function createOnlineBooking(programId: number, input: OnlineCreation, mailer = sendMail) {
  const row = await bookingTransaction(async (tx) => {
    const program = await publishedBookingProgram(tx, programId, "WRITE");
    const now = await consumeBookingCode(tx, creationProof(programId, input), input);
    if (!now) return null;
    return book(tx, program, input, now);
  });
  if (!row) throw invalidBookingCode();
  const deliveryStatus = await sendAndRecordConfirmation(row, mailer);
  const receiptTime = new Date();
  return { booking: bookingView(row, receiptTime), deliveryStatus, ...issueBookingAccess(input.email) };
}

export async function createStaffBooking(token: string, programId: number, input: StaffCreation, mailer = sendMail) {
  const result = await bookingTransaction(async (tx) => {
    const staff = await authorize(tx, token, EVENTS_MANAGE_PERMISSION, input.expectedSessionId);
    const program = await publishedBookingProgram(tx, programId, "WRITE");
    const now = new Date();
    return { row: await book(tx, program, input, now, staff.id), employeeId: staff.id };
  });
  const deliveryStatus = await sendAndRecordConfirmation(result.row, mailer, result.employeeId);
  const receiptTime = new Date();
  return { booking: staffBookingView(result.row, receiptTime), deliveryStatus };
}

export function lookupOwnBookings(email: string, page: Pagination) {
  return transaction(async (tx) => {
    const { rows, total } = await findBookingPage(tx, { by: "EMAIL", value: email }, page);
    const statuses = await latestBookingDeliveryStatuses(tx, rows.map(({ id }) => id));
    const cancelled = await bookingsCancelledByEvent(tx, rows);
    const now = new Date();
    return pageResult(rows.map((row) => ({
      ...bookingView(row, now, false, cancelled.has(row.id)),
      deliveryStatus: lookupDeliveryStatus(row, statuses.get(row.id)),
    })), page, total);
  }, "RepeatableRead");
}

export function lookupStaffBookings(token: string, programId: number, input: StaffLookup) {
  return transaction(async (tx) => {
    await authorize(tx, token, EVENTS_MANAGE_PERMISSION, input.expectedSessionId);
    await requireProgramExists(tx, programId);
    const { by, value } = input.search;
    let condition: Parameters<typeof findBookingPage>[1];
    switch (by) {
      case "CODE":
        condition = { by, value: bookingId(value) };
        break;
      case "PHONE":
        condition = { by, value: normalizePhone(value) ?? "" };
        break;
      case "EMAIL":
        condition = { by, value };
        break;
    }
    const { rows, total } = await findBookingPage(tx, condition, input, programId);
    const statuses = await latestBookingDeliveryStatuses(tx, rows.map(({ id }) => id));
    const cancelled = await bookingsCancelledByEvent(tx, rows);
    const now = new Date();
    return pageResult(rows.map((row) => ({
      ...staffBookingView(row, now, cancelled.has(row.id)),
      deliveryStatus: lookupDeliveryStatus(row, statuses.get(row.id)),
    })), input, total);
  }, "RepeatableRead");
}

function requireScopedBooking(row: BookingRow | null, actor: Actor) {
  if (!row || ("token" in actor ? row.specialEventId !== actor.programId : normalizeEmail(row.email) !== actor.email))
    throw new ApiError(404, "EVENT_BOOKING_NOT_FOUND");
  return row;
}

async function lockedScopedBooking(tx: Transaction, actor: Actor, code: string) {
  const id = bookingId(code);
  const staff = "token" in actor
    ? await authorize(tx, actor.token, EVENTS_MANAGE_PERMISSION, actor.expectedSessionId)
    : undefined;
  const target = requireScopedBooking(await findBooking(tx, id), actor);
  await lockProgramContext(tx, target.specialEventId);
  const booking = requireScopedBooking(await findBooking(tx, target.id), actor);
  return { booking, employeeId: staff?.id, now: new Date() };
}

export function cancelEventBooking(actor: Actor, code: string, reason?: string) {
  return bookingTransaction(async (tx) => {
    const { booking, employeeId, now } = await lockedScopedBooking(tx, actor, code);
    const staff = employeeId !== undefined;
    if (booking.status === "CANCELLED") {
      const cancelled = await bookingsCancelledByEvent(tx, [booking]);
      return bookingView(booking, now, staff, cancelled.has(booking.id));
    }
    const arrived = arrivedGuestCount(booking);
    const { program, cancellationDeadline } = booking.specialEvent;
    const status = effectiveBookingStatus(booking, program, now, arrived);
    const blocked = cancellationBlock(status, Boolean(booking.eventAttendance?.eventCheckIns.length), cancellationDeadline, now, staff);
    if (blocked) throw new ApiError(409, blocked);
    const cancelled = await cancelBooking(tx, booking.id);
    await audit(tx, {
      employeeId, action: "BOOKING_CANCELLED", entityType: "EventBooking", entityKey: { id: booking.id },
      details: {
        programId: booking.specialEventId, source: staff ? "STAFF_ASSISTED" : "ONLINE",
        reason: reason ?? "CUSTOMER_SELF_CANCELLED", admittedGuestCount: arrived, cancelledGuestCount: booking.guestCount - arrived,
      },
    });
    return bookingView(cancelled, now, staff);
  });
}

export async function resendEventConfirmation(actor: Actor, code: string, mailer = sendMail) {
  const result = await bookingTransaction(async (tx) => {
    const { booking, employeeId, now } = await lockedScopedBooking(tx, actor, code);
    const { program } = booking.specialEvent;
    if (program.status !== "PUBLISHED" || program.scheduleDisruptedAt ||
        !holdsPlaces(effectiveBookingStatus(booking, program, now, arrivedGuestCount(booking)))) {
      throw new ApiError(409, "BOOKING_CONFIRMATION_UNAVAILABLE");
    }
    return { booking, employeeId };
  });
  return { deliveryStatus: await sendAndRecordConfirmation(result.booking, mailer, result.employeeId) };
}
