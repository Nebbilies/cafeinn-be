import { pageOffset } from "../../common/pagination.ts";
import type { Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import {
  ACTIVE_HOLD_STATES, RECONCILIATION_BOOKING_LIMIT, RECONCILIATION_EVENT_LIMIT,
} from "./constants/event-reservations.constants.ts";

const attendance = {
  select: { eventCheckIns: { select: { guestCount: true } } },
} satisfies Prisma.EventAttendanceDefaultArgs;

const bookingInclude = {
  eventAttendance: attendance,
  specialEvent: { include: { program: true } },
} satisfies Prisma.EventBookingInclude;

export type BookingRow = Prisma.EventBookingGetPayload<{ include: typeof bookingInclude }>;

export function findBooking(tx: Transaction, id: number) {
  return tx.eventBooking.findUnique({ where: { id }, include: bookingInclude });
}

export function createBooking(tx: Transaction, data: Prisma.EventBookingUncheckedCreateInput) {
  return tx.eventBooking.create({ data, include: bookingInclude });
}

export function cancelBooking(tx: Transaction, id: number) {
  return tx.eventBooking.update({ where: { id }, data: { status: "CANCELLED" }, include: bookingInclude });
}

export function activeBookingPhones(tx: Transaction, programId: number, now: Date) {
  return tx.eventBooking.findMany({
    where: {
      specialEventId: programId,
      OR: [
        { status: "ARRIVED" },
        { status: { in: [...ACTIVE_HOLD_STATES] }, holdUntil: { gt: now } },
      ],
    },
    select: { phone: true },
  });
}

type Search = { by: "CODE"; value: number } | { by: "EMAIL" | "PHONE"; value: string };

function searchCondition(search: Search) {
  if (search.by === "CODE") return Prisma.sql`id = ${search.value}`;
  if (search.by === "EMAIL")
    return Prisma.sql`
      CAST(LOWER(REGEXP_REPLACE(email, '^[[:space:]]+|[[:space:]]+$', '')) AS BINARY) = CAST(${search.value} AS BINARY)
    `;
  const phone = search.value;
  const formats = [phone, `+${phone}`, `00${phone}`];
  if (phone.startsWith("84")) formats.push(`0${phone.slice(2)}`);
  return Prisma.sql`REGEXP_REPLACE(phone, '[[:space:]().-]', '') IN (${Prisma.join(formats)})`;
}

export async function findBookingPage(
  tx: Transaction,
  search: Search,
  page: { page: number; pageSize: number },
  programId?: number,
) {
  const scope = programId === undefined ? Prisma.empty : Prisma.sql`AND special_event_id = ${programId}`;
  const filter = Prisma.sql`${searchCondition(search)} ${scope}`;
  const [counts, ids] = await Promise.all([
    tx.$queryRaw<{ total: bigint }[]>`SELECT COUNT(*) AS total FROM event_bookings WHERE ${filter}`,
    tx.$queryRaw<{ id: number }[]>`
      SELECT id FROM event_bookings WHERE ${filter}
      ORDER BY created_at DESC, id DESC LIMIT ${page.pageSize} OFFSET ${pageOffset(page)}
    `,
  ]);
  const rows = await tx.eventBooking.findMany({
    where: { id: { in: ids.map(({ id }) => id) } },
    include: bookingInclude,
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
  });
  return { rows, total: Number(counts[0]?.total ?? 0) };
}

function reconciliationCandidates(now: Date, concluded: boolean): Prisma.EventBookingWhereInput {
  const dueHold = { status: { in: [...ACTIVE_HOLD_STATES] }, holdUntil: { lte: now } };
  if (!concluded) return dueHold;
  return {
    OR: [
      dueHold,
      {
        status: { in: ["HELD", "HOLD_EXPIRED"] },
        OR: [{ eventAttendance: null }, { eventAttendance: { eventCheckIns: { none: {} } } }],
      },
    ],
  };
}

export function dueEventIds(tx: Transaction, now: Date, afterId: number) {
  return tx.specialEvent.findMany({
    where: {
      programId: { gt: afterId },
      OR: [
        { eventBookings: { some: reconciliationCandidates(now, false) } },
        {
          program: { status: "PUBLISHED", endsAt: { lte: now } },
          eventBookings: { some: reconciliationCandidates(now, true) },
        },
      ],
    },
    orderBy: { programId: "asc" },
    take: RECONCILIATION_EVENT_LIMIT,
    select: { programId: true },
  });
}

export function dueBookings(tx: Transaction, programId: number, now: Date, concluded: boolean) {
  return tx.eventBooking.findMany({
    where: { specialEventId: programId, ...reconciliationCandidates(now, concluded) },
    include: { eventAttendance: attendance },
    orderBy: { id: "asc" },
    take: RECONCILIATION_BOOKING_LIMIT,
  });
}

export function updateBookingStatus(tx: Transaction, id: number, status: "ARRIVED" | "NO_SHOW" | "HOLD_EXPIRED") {
  return tx.eventBooking.update({ where: { id }, data: { status } });
}
