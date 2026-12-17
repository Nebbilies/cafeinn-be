import type { Transaction } from '../../database/transaction.ts';
import { Prisma } from '../../generated/prisma/client.ts';
import { MAX_METRIC_ROWS } from './operational-metrics.constants.ts';
import type { MetricPeriod } from './operational-metrics.schema.ts';

export async function findPreparationStats(tx: Transaction, { start, end }: MetricPeriod) {
  // TODO: Have the kitchen workflow record ITEM_PREPARED with the OrderItem ID and completion time.
  const [stats] = await tx.$queryRaw<{ samples: string; microseconds: string; missing: number | bigint }[]>`
    WITH completions AS (
      SELECT CAST(JSON_UNQUOTE(JSON_EXTRACT(entity_key, '$.id')) AS BINARY) AS item_ref,
             MAX(created_at) AS prepared_at
      FROM audit_logs WHERE action = 'ITEM_PREPARED' AND entity_type = 'OrderItem'
      GROUP BY item_ref
    )
    SELECT CAST(COUNT(CASE WHEN c.prepared_at >= ${start} AND c.prepared_at < ${end}
                                AND c.prepared_at >= i.created_at THEN 1 END) AS CHAR) AS samples,
           CAST(COALESCE(SUM(CASE WHEN c.prepared_at >= ${start} AND c.prepared_at < ${end}
                                       AND c.prepared_at >= i.created_at
                    THEN TIMESTAMPDIFF(MICROSECOND, i.created_at, c.prepared_at) END), 0) AS CHAR) AS microseconds,
           COALESCE(MAX(CASE WHEN (c.prepared_at IS NULL OR c.prepared_at < i.created_at)
                                  AND i.updated_at >= ${start} AND i.updated_at < ${end} THEN 1 ELSE 0 END), 0) AS missing
    FROM order_items i LEFT JOIN completions c ON c.item_ref = CAST(i.id AS BINARY)
    WHERE i.prepared_quantity > 0 AND i.prepared_quantity + i.cancelled_quantity = i.quantity
      AND i.created_at < ${end}`;
  return stats;
}

export function findMetricPrograms(tx: Transaction, { start, end }: MetricPeriod, movementEventIds: number[]) {
  return tx.program.findMany({
    where: {
      kind: 'SPECIAL', specialEvent: { isNot: null },
      AND: [
        { OR: [{ startsAt: { gte: start, lt: end } }, { id: { in: movementEventIds } }] },
        { OR: [
          { status: 'PUBLISHED' },
          { status: 'CANCELLED', specialEvent: { is: {
            eventAttendances: { some: { eventCheckIns: { some: { createdAt: { lt: end } } } } },
          } } },
        ] },
      ],
    },
    select: { id: true, name: true, startsAt: true, endsAt: true, status: true },
    orderBy: [{ startsAt: 'asc' }, { id: 'asc' }],
    take: MAX_METRIC_ROWS + 1,
  });
}

export function findBookingOutcomes(tx: Transaction, eventIds: number[], end: Date) {
  return tx.eventBooking.groupBy({
    by: ['specialEventId', 'status'],
    where: { specialEventId: { in: eventIds }, status: { not: 'CANCELLED' }, createdAt: { lt: end } },
    _count: { _all: true },
  });
}

export function findExpiredBookingsWithArrivals(tx: Transaction, eventIds: number[], end: Date) {
  return tx.eventBooking.groupBy({
    by: ['specialEventId'],
    where: {
      specialEventId: { in: eventIds },
      status: 'HOLD_EXPIRED',
      createdAt: { lt: end },
      eventAttendance: { is: { eventCheckIns: { some: { createdAt: { lt: end }, guestCount: { gt: 0 } } } } },
    },
    _count: { _all: true },
  });
}

export function findEventArrivals(tx: Transaction, eventIds: number[], end: Date) {
  if (eventIds.length === 0) return [];
  return tx.$queryRaw<{ eventId: number; arrivals: string }[]>(Prisma.sql`
    SELECT a.special_event_id AS eventId, CAST(SUM(c.guest_count) AS CHAR) AS arrivals
    FROM event_check_ins c JOIN event_attendances a ON a.id = c.attendance_id
    WHERE a.special_event_id IN (${Prisma.join(eventIds)}) AND c.created_at < ${end}
    GROUP BY a.special_event_id`);
}

export function findEventOrderLinks(tx: Transaction, orderIds: number[]) {
  return tx.eventSurcharge.findMany({
    where: { orderId: { in: orderIds } },
    select: { orderId: true, checkIn: { select: { attendance: { select: { specialEventId: true } } } } },
    take: MAX_METRIC_ROWS + 1,
  });
}

export function findEventArtists(tx: Transaction, eventIds: number[]) {
  return tx.artistAssignment.findMany({
    where: {
      status: 'PARTICIPATING', scheduleSlot: {
        kind: 'PERFORMANCE',
        scheduleVersion: { status: 'PUBLISHED', publishedForProgram: { is: { id: { in: eventIds } } } },
      },
    },
    select: {
      artist: { select: { id: true, stageName: true } },
      scheduleSlot: { select: { scheduleVersion: { select: { programId: true } } } },
    },
    take: MAX_METRIC_ROWS + 1,
  });
}

export function findMetricRooms(tx: Transaction, { start, end }: MetricPeriod) {
  return tx.studyRoom.findMany({
    where: { createdAt: { lt: end }, OR: [{ deletedAt: null }, { deletedAt: { gt: start } }] },
    select: { id: true, name: true, createdAt: true, deletedAt: true },
    orderBy: [{ name: 'asc' }, { id: 'asc' }],
    take: MAX_METRIC_ROWS + 1,
  });
}

export function findRoomUse(tx: Transaction, roomIds: number[], { start, end }: MetricPeriod) {
  return tx.roomRental.findMany({
    where: {
      roomId: { in: roomIds }, checkedInAt: { lt: end },
      OR: [{ checkedOutAt: null }, { checkedOutAt: { gt: start } }],
    },
    select: { roomId: true, checkedInAt: true, checkedOutAt: true },
    orderBy: [{ roomId: 'asc' }, { checkedInAt: 'asc' }, { id: 'asc' }],
    take: MAX_METRIC_ROWS + 1,
  });
}

export function findClosedShifts(tx: Transaction, { start, end }: MetricPeriod) {
  return tx.cashierShift.findMany({
    where: { closedAt: { gte: start, lt: end } },
    select: {
      id: true, openedAt: true, closedAt: true, countedCash: true, openingCashAdjustment: true, explanation: true,
      previousShift: { select: { countedCash: true } },
    },
    orderBy: [{ closedAt: 'asc' }, { id: 'asc' }],
    take: MAX_METRIC_ROWS + 1,
  });
}

export function findShiftCloseEvidence(tx: Transaction, { start, end }: MetricPeriod) {
  return tx.auditLog.findMany({
    where: { action: 'SHIFT_CLOSED', entityType: 'CashierShift', createdAt: { gte: start, lt: end } },
    select: { entityKey: true, details: true, createdAt: true },
    take: MAX_METRIC_ROWS + 1,
  });
}
