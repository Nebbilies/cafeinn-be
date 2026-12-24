import { pageOffset } from "../../common/pagination.ts";
import { resourceId } from "../../common/schemas/resource-id.schema.ts";
import { escapeLike } from "../../common/utils/escape-like.ts";
import { storedPhoneMatches } from "../../common/utils/phone-sql.ts";
import { normalizePhone } from "../../common/utils/phone.ts";
import type { Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import { bookingCodeInput, bookingId } from "../event-reservations/event-reservations.public.ts";
import type { AdmissionQuery } from "./event-admissions.schema.ts";

const bookingContact = { select: { id: true, contactName: true, phone: true } };
const arrivalCounts = { select: { guestCount: true } };
const latestFirst = [{ createdAt: "desc" }, { id: "desc" }] satisfies Prisma.EventAttendanceOrderByWithRelationInput[];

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

export function findAttendanceForBatch(tx: Transaction, programId: number, id: number) {
  return tx.eventAttendance.findFirst({
    where: { id, specialEventId: programId },
    select: { id: true, eventBookingId: true, eventCheckIns: arrivalCounts },
  });
}

export async function hasDirectPhone(
  tx: Transaction,
  programId: number,
  phone: string,
) {
  const rows = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM event_attendances
    WHERE special_event_id = ${programId} AND event_booking_id IS NULL
      AND ${storedPhoneMatches(Prisma.sql`phone`, phone)}
    LIMIT 1
  `;
  return rows.length > 0;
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

/** One event surcharge as billed on its order, without attendance context. */
export type LockedEventSurcharge = {
  id: number;
  orderId: number | null;
  amount: number;
};

type RawLockedEventSurcharge = {
  id: number | bigint;
  orderId: number | bigint | null;
  amount: number | bigint;
};

function toLockedEventSurcharge(
  row: RawLockedEventSurcharge,
): LockedEventSurcharge {
  return {
    id: Number(row.id),
    orderId: row.orderId === null ? null : Number(row.orderId),
    amount: Number(row.amount),
  };
}

/** Lock one event surcharge row `FOR UPDATE` inside the caller's transaction. */
export async function lockEventSurchargeRow(
  tx: Transaction,
  surchargeId: number,
): Promise<LockedEventSurcharge | null> {
  const [row] = await tx.$queryRaw<RawLockedEventSurcharge[]>`
    SELECT id, order_id AS orderId, amount
    FROM event_surcharges
    WHERE id = ${surchargeId}
    FOR UPDATE`;
  return row === undefined ? null : toLockedEventSurcharge(row);
}

/** Read one event surcharge before the caller acquires its row lock. */
export function findEventSurchargeRow(
  tx: Transaction,
  surchargeId: number,
): Promise<LockedEventSurcharge | null> {
  return tx.eventSurcharge.findUnique({
    where: { id: surchargeId },
    select: { id: true, orderId: true, amount: true },
  });
}

/** Rewrite the billed amount of one locked surcharge row, leaving attendance untouched. */
export function updateEventSurchargeAmount(
  tx: Transaction,
  surchargeId: number,
  amount: number,
): Promise<{ id: number; amount: number }> {
  return tx.eventSurcharge.update({
    where: { id: surchargeId },
    data: { amount },
    select: { id: true, amount: true },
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

function searchFilter(search: string) {
  if (bookingCodeInput.safeParse(search).success)
    return Prisma.sql`a.event_booking_id = ${bookingId(search)}`;
  const explicitId = search.startsWith("#");
  const attendanceId = resourceId.safeParse(explicitId ? search.slice(1) : search);
  if (explicitId && attendanceId.success)
    return Prisma.sql`a.id = ${attendanceId.data}`;

  const match = "%" + escapeLike(search) + "%";
  const normalized = normalizePhone(search);
  const phoneMatch = normalized
    ? Prisma.sql`${storedPhoneMatches(Prisma.sql`a.phone`, normalized)}
        OR ${storedPhoneMatches(Prisma.sql`b.phone`, normalized)}`
    : Prisma.sql`a.phone LIKE ${match} OR b.phone LIKE ${match}`;

  const matchesId = attendanceId.success ? Prisma.sql`OR a.id = ${attendanceId.data}` : Prisma.empty;
  return Prisma.sql`(a.contact_name LIKE ${match} OR b.contact_name LIKE ${match} OR ${phoneMatch} ${matchesId})`;
}

export async function attendancePage(
  tx: Transaction,
  programId: number,
  query: AdmissionQuery,
) {
  const search = query.search ? Prisma.sql`AND ${searchFilter(query.search)}` : Prisma.empty;
  const scope = Prisma.sql`FROM event_attendances a
    LEFT JOIN event_bookings b ON a.event_booking_id = b.id
    WHERE a.special_event_id = ${programId} ${search}`;
  const [counts, ids] = await Promise.all([
    tx.$queryRaw<{ total: bigint }[]>`SELECT COUNT(*) AS total ${scope}`,
    tx.$queryRaw<{ id: number }[]>`SELECT a.id ${scope}
      ORDER BY a.created_at DESC, a.id DESC LIMIT ${query.pageSize} OFFSET ${pageOffset(query)}`,
  ]);
  const rows = await tx.eventAttendance.findMany({
    where: { id: { in: ids.map(({ id }) => id) } },
    include: { eventBooking: bookingContact, eventCheckIns: arrivalCounts },
    orderBy: latestFirst,
  });
  return { total: Number(counts[0]?.total ?? 0), rows };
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

export function collectedSurcharges(tx: Transaction, ids: number[]) {
  if (ids.length === 0) return [];
  return tx.paymentAllocation.groupBy({
    by: ["eventSurchargeId"],
    where: {
      eventSurchargeId: { in: ids },
      transaction: { kind: "COLLECTION", status: "SUCCEEDED" },
    },
    _sum: { amount: true },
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
