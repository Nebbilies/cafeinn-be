import type { Transaction } from '../../database/transaction.ts';
import { readRecordedMoney } from '../collection-refunds/collection-refunds.public.ts';
import { findBookingOutcomes, findEventArrivals, findEventArtists, findEventOrderLinks, findExpiredBookingsWithArrivals, findMetricPrograms } from './operational-metrics.repository.ts';
import type { MetricIssue, MetricOutput, MetricPeriod } from './operational-metrics.schema.ts';
import { boundedMetricRows } from './utils/metric-limits.ts';

async function eventRevenue(tx: Transaction, period: MetricPeriod) {
  const { movements, missing } = await readRecordedMoney(tx, {
    from: period.start.toISOString(), to: period.end.toISOString(), groupBy: 'day',
  });
  const itemOrders = [...new Set(movements.filter(({ source }) => source === 'ORDER_ITEMS').map(({ orderId }) => orderId))];
  const eventsByOrder = new Map<number, Set<number>>();
  for (const link of boundedMetricRows(await findEventOrderLinks(tx, itemOrders))) {
    if (link.orderId === null) continue;
    const ids = eventsByOrder.get(link.orderId) ?? new Set<number>();
    ids.add(link.checkIn.attendance.specialEventId);
    eventsByOrder.set(link.orderId, ids);
  }
  const revenueByEvent = new Map<number, bigint>();
  const ambiguousEventIds = new Set<number>();
  for (const movement of movements) {
    let eventId = movement.eventId;
    if (movement.source === 'ORDER_ITEMS') {
      const ids = eventsByOrder.get(movement.orderId);
      if (!ids) continue;
      // TODO: Use the direct order-to-event attribution when POS supplies it.
      if (ids.size > 1) {
        for (const id of ids) ambiguousEventIds.add(id);
        continue;
      }
      eventId = ids.values().next().value ?? null;
    }
    if (eventId === null) continue;
    let amount = BigInt(movement.amount);
    if (movement.kind === 'REFUND') amount = -amount;
    revenueByEvent.set(eventId, (revenueByEvent.get(eventId) ?? 0n) + amount);
  }
  return { revenueByEvent, ambiguousEventIds, missing };
}

export async function eventMetrics(tx: Transaction, period: MetricPeriod, issues: Set<MetricIssue>): Promise<Pick<MetricOutput, 'events' | 'artists'>> {
  const { revenueByEvent, ambiguousEventIds, missing } = await eventRevenue(tx, period);
  const movementEventIds = [...new Set([...revenueByEvent.keys(), ...ambiguousEventIds])];
  const programs = boundedMetricRows(await findMetricPrograms(tx, period, movementEventIds));
  const countedPrograms = programs.filter(({ startsAt }) => startsAt >= period.start && startsAt < period.end);
  const countedEventIds = countedPrograms.map(({ id }) => id);
  const countedIds = new Set(countedEventIds);
  const stats = new Map(programs.filter(({ id }) => countedIds.has(id) || revenueByEvent.has(id)).map(({ id, name }) => [id, {
    name, bookings: 0, resolved: 0, noShows: 0, arrivals: 0, revenue: revenueByEvent.get(id) ?? 0n,
  }]));

  const [outcomes, expiredWithArrivals] = await Promise.all([
    findBookingOutcomes(tx, countedEventIds, period.end),
    findExpiredBookingsWithArrivals(tx, countedEventIds, period.end),
  ]);
  for (const { specialEventId, status, _count } of outcomes) {
    const event = stats.get(specialEventId)!;
    event.bookings += _count._all;
    if (status === 'NO_SHOW') event.noShows += _count._all;
    if (status === 'NO_SHOW' || status === 'ARRIVED' || status === 'PARTIALLY_ARRIVED') event.resolved += _count._all;
  }
  for (const { specialEventId, _count } of expiredWithArrivals) {
    stats.get(specialEventId)!.resolved += _count._all;
  }
  if (countedPrograms.some(({ id, endsAt }) => {
    const { bookings, resolved } = stats.get(id)!;
    return endsAt < period.end && bookings !== resolved;
  })) issues.add('BOOKING_OUTCOMES_UNRESOLVED');
  for (const { eventId, arrivals } of await findEventArrivals(tx, countedEventIds, period.end)) {
    stats.get(eventId)!.arrivals = Number(arrivals);
  }

  if (missing) issues.add('EVENT_REVENUE_EVIDENCE_MISSING');
  if (programs.some(({ id }) => ambiguousEventIds.has(id))) issues.add('EVENT_ORDER_ATTRIBUTION_AMBIGUOUS');
  if (stats.size === 0) return { events: [], artists: [] };

  const byArtist = new Map<number, { name: string; programIds: Set<number> }>();
  const publishedIds = programs.filter(({ id, status }) => status === 'PUBLISHED' && stats.has(id)).map(({ id }) => id);
  for (const { artist, scheduleSlot } of boundedMetricRows(await findEventArtists(tx, publishedIds))) {
    const entry = byArtist.get(artist.id) ?? { name: artist.stageName, programIds: new Set<number>() };
    entry.programIds.add(scheduleSlot.scheduleVersion.programId);
    byArtist.set(artist.id, entry);
  }
  const artists = [...byArtist.entries()].toSorted(([idA, a], [idB, b]) => a.name.localeCompare(b.name) || idA - idB)
    .map(([, { name, programIds }]) => {
      let attendance = 0;
      let events = 0;
      let revenue = 0n;
      for (const id of programIds) {
        const event = stats.get(id)!;
        attendance += event.arrivals;
        revenue += event.revenue;
        if (countedIds.has(id)) events += 1;
      }
      return { name, events, attendance, revenue: Number(revenue) };
    });
  const events = [...stats.values()].map(({ name, bookings, arrivals, noShows, resolved, revenue }) => {
    let noShowRate = 0;
    if (resolved > 0) noShowRate = noShows / resolved;
    return { name, bookings, arrivals, noShowRate, revenue: Number(revenue) };
  });
  return { events, artists };
}
