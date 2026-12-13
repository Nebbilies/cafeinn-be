import type { Transaction } from "../../database/transaction.ts";
import { Prisma } from "../../generated/prisma/client.ts";

export async function findEventSeatUsage(
  tx: Transaction,
  eventIds: number[],
  now: Date,
) {
  const usage = new Map<number, { arrived: number; held: number }>();
  if (eventIds.length === 0) return usage;

  const eventList = Prisma.join(eventIds);
  const rows = await tx.$queryRaw<{
    eventId: number;
    arrived: Prisma.Decimal;
    held: Prisma.Decimal;
  }[]>`
    WITH arrivals AS (
      SELECT a.special_event_id, a.event_booking_id, SUM(c.guest_count) AS guests
      FROM event_attendances a
      JOIN event_check_ins c ON c.attendance_id = a.id
      WHERE a.special_event_id IN (${eventList})
      GROUP BY a.special_event_id, a.event_booking_id
    ), usage_by_source AS (
      SELECT special_event_id, guests AS arrived, 0 AS held FROM arrivals
      UNION ALL
      SELECT b.special_event_id, 0, GREATEST(0, CAST(b.guest_count AS SIGNED) - COALESCE(a.guests, 0))
      FROM event_bookings b
      LEFT JOIN arrivals a ON a.event_booking_id = b.id AND a.special_event_id = b.special_event_id
      WHERE b.special_event_id IN (${eventList})
        AND b.status IN ('HELD', 'PARTIALLY_ARRIVED') AND b.hold_until > ${now}
    )
    SELECT special_event_id AS eventId, SUM(arrived) AS arrived, SUM(held) AS held
    FROM usage_by_source
    GROUP BY special_event_id
  `;

  for (const row of rows) {
    usage.set(row.eventId, { arrived: Number(row.arrived), held: Number(row.held) });
  }
  return usage;
}
