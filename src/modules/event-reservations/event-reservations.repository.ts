import { audit } from "../../common/audit/audit.ts";
import { pageOffset } from "../../common/pagination.ts";
import type { Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";
import { storedPhoneMatches } from "../../common/utils/phone-sql.ts";
import {
  ACTIVE_HOLD_STATES, BOOKING_DELIVERY_ENTITY, RECONCILIATION_BOOKING_LIMIT, RECONCILIATION_EVENT_LIMIT,
} from "./constants/event-reservations.constants.ts";
import { confirmationAttemptStatus, type ConfirmationAttemptStatus } from "./event-reservations.schema.ts";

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
  return storedPhoneMatches(Prisma.sql`phone`, search.value);
}

export async function findBookingsByPhone(tx: Transaction, programId: number, phone: string) {
  const ids = await tx.$queryRaw<{ id: number }[]>`
    SELECT id FROM event_bookings WHERE special_event_id = ${programId}
      AND ${searchCondition({ by: "PHONE", value: phone })}
  `;
  return tx.eventBooking.findMany({
    where: { id: { in: ids.map(({ id }) => id) } },
    include: { eventAttendance: attendance },
  });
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

export function recordBookingDelivery(
  tx: Transaction,
  bookingId: number,
  details: { deliveryStatus: ConfirmationAttemptStatus; startedAt: string },
  employeeId?: number,
) {
  return audit(tx, {
    action: "RECORD_UPDATED",
    entityType: BOOKING_DELIVERY_ENTITY,
    entityKey: { bookingId },
    details,
    employeeId,
  });
}

export async function bookingsCancelledByEvent(tx: Transaction, rows: Pick<BookingRow, "id" | "status">[]) {
  const ids = rows.filter(({ status }) => status === "CANCELLED").map(({ id }) => id);
  if (ids.length === 0) return new Set<number>();

  // Manual cancellation audits carry a source and may contain arbitrary reason text.
  const bookingId = Prisma.sql`CAST(JSON_UNQUOTE(JSON_EXTRACT(entity_key, '$.id')) AS UNSIGNED)`;
  const matches = await tx.$queryRaw<{ bookingId: bigint }[]>`
    SELECT DISTINCT ${bookingId} AS bookingId
    FROM audit_logs
    WHERE action = 'BOOKING_CANCELLED' AND entity_type = 'EventBooking'
      AND ${bookingId} IN (${Prisma.join(ids)})
      AND JSON_UNQUOTE(JSON_EXTRACT(details, '$.reason')) = 'EVENT_CANCELLED'
      AND JSON_CONTAINS_PATH(details, 'one', '$.source') = 0
  `;
  return new Set(matches.map((match) => Number(match.bookingId)));
}

export async function latestBookingDeliveryStatuses(tx: Transaction, bookingIds: number[]) {
  const statuses = new Map<number, ConfirmationAttemptStatus>();
  if (bookingIds.length === 0) return statuses;

  const bookingId = Prisma.sql`CAST(JSON_UNQUOTE(JSON_EXTRACT(entity_key, '$.bookingId')) AS UNSIGNED)`;
  const rows = await tx.$queryRaw<{ bookingId: bigint; deliveryStatus: unknown }[]>`
    SELECT bookingId, deliveryStatus
    FROM (
      SELECT ${bookingId} AS bookingId,
        JSON_UNQUOTE(JSON_EXTRACT(details, '$.deliveryStatus')) AS deliveryStatus,
        ROW_NUMBER() OVER (
          PARTITION BY ${bookingId}
          ORDER BY JSON_UNQUOTE(JSON_EXTRACT(details, '$.startedAt')) DESC, id DESC
        ) AS delivery_rank
      FROM audit_logs
      WHERE entity_type = ${BOOKING_DELIVERY_ENTITY} AND action = 'RECORD_UPDATED'
        AND ${bookingId} IN (${Prisma.join(bookingIds)})
    ) AS ranked_deliveries
    WHERE delivery_rank = 1
  `;
  for (const row of rows) {
    const parsed = confirmationAttemptStatus.safeParse(row.deliveryStatus);
    if (parsed.success) statuses.set(Number(row.bookingId), parsed.data);
  }
  return statuses;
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
