import { pageOffset } from "../../common/pagination.ts";
import type { Transaction } from "../../database/transaction.ts";
import type { Prisma } from "../../generated/prisma/client.ts";
import {
  bookingId,
  normalizePhone,
  storedPhoneFormats,
} from "../event-reservations/utils/booking-identity.ts";
import { bookingCodeInput } from "../event-reservations/utils/booking-validation.ts";
import type { AdmissionQuery } from "./event-admissions.schema.ts";

const bookingContact = { select: { id: true, contactName: true, phone: true } };

export function existingAdmission(
  tx: Transaction,
  programId: number,
  operationId: string,
) {
  return tx.auditLog.findFirst({
    where: {
      action: "CHECKIN_RECORDED",
      entityType: "EventCheckIn",
      AND: [
        { details: { path: "$.programId", equals: programId } },
        { details: { path: "$.operationId", equals: operationId } },
      ],
    },
    select: { employeeId: true, details: true },
    orderBy: { id: "asc" },
  });
}

export function bookedAttendance(
  tx: Transaction,
  programId: number,
  bookingId: number,
) {
  return tx.eventAttendance.upsert({
    where: { eventBookingId: bookingId },
    create: { specialEventId: programId, eventBookingId: bookingId },
    update: {},
    select: { id: true },
  });
}

export function directAttendance(
  tx: Transaction,
  programId: number,
  contactName: string,
  phone: string,
) {
  return tx.eventAttendance.create({
    data: { specialEventId: programId, contactName, phone },
    select: { id: true },
  });
}

export async function hasDirectPhone(
  tx: Transaction,
  programId: number,
  phone: string,
) {
  const rows = await tx.eventAttendance.findMany({
    where: { specialEventId: programId, eventBookingId: null },
    select: { phone: true },
  });
  return rows.some((row) => normalizePhone(row.phone) === phone);
}

export function createCheckIn(
  tx: Transaction,
  attendanceId: number,
  guestCount: number,
  now: Date,
) {
  return tx.eventCheckIn.create({
    data: { attendanceId, guestCount, createdAt: now },
  });
}

export function createSurcharge(
  tx: Transaction,
  checkInId: number,
  unitPrice: number,
  amount: number,
  now: Date,
) {
  return tx.eventSurcharge.create({
    data: { checkInId, unitPrice, amount, createdAt: now, updatedAt: now },
  });
}

export function setArrivalStatus(
  tx: Transaction,
  id: number,
  status: "PARTIALLY_ARRIVED" | "ARRIVED",
) {
  return tx.eventBooking.update({
    where: { id },
    data: { status },
    select: { id: true },
  });
}

function searchFilter(search: string): Prisma.EventAttendanceWhereInput {
  if (bookingCodeInput.safeParse(search).success)
    return { eventBookingId: bookingId(search) };
  const match = { contains: search.replace(/[\\%_]/g, "\\$&") };
  const normalized = normalizePhone(search);
  const phoneMatch = normalized ? { in: [...new Set([search, ...storedPhoneFormats(normalized)])] } : match;
  return {
    OR: [
      { contactName: match },
      { phone: phoneMatch },
      { eventBooking: { OR: [{ contactName: match }, { phone: phoneMatch }] } },
    ],
  };
}

export async function attendancePage(
  tx: Transaction,
  programId: number,
  query: AdmissionQuery,
) {
  const where = {
    specialEventId: programId,
    ...(query.search ? searchFilter(query.search) : {}),
  };
  const [total, rows] = await Promise.all([
    tx.eventAttendance.count({ where }),
    tx.eventAttendance.findMany({
      where,
      include: {
        eventBooking: bookingContact,
        eventCheckIns: { select: { guestCount: true } },
      },
      orderBy: [{ createdAt: "desc" }, { id: "desc" }],
      skip: pageOffset(query),
      take: query.pageSize,
    }),
  ]);
  return { total, rows };
}

export function attendanceDetail(
  tx: Transaction,
  programId: number,
  id: number,
) {
  return tx.eventAttendance.findFirst({
    where: { id, specialEventId: programId },
    include: {
      eventBooking: bookingContact,
      eventCheckIns: {
        include: { eventSurcharge: true },
        orderBy: [{ createdAt: "asc" }, { id: "asc" }],
      },
    },
  });
}

export function checkInAudit(tx: Transaction, attendanceId: number) {
  return tx.auditLog.findMany({
    where: {
      action: "CHECKIN_RECORDED",
      entityType: "EventCheckIn",
      details: { path: "$.attendanceId", equals: attendanceId },
    },
    select: { employeeId: true, entityKey: true, details: true },
  });
}
