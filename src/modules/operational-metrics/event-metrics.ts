import type { Transaction } from '../../database/transaction.ts';
import { readRecordedMoney } from '../collection-refunds/collection-refunds.public.ts';
import { findBookingOutcomes, findEventArrivals, findEventArtists, findEventOrderLinks, findMetricPrograms } from './operational-metrics.repository.ts';
import type { MetricIssue, MetricOutput, MetricPeriod } from './operational-metrics.schema.ts';
import { boundedMetricRows } from './utils/metric-limits.ts';

export async function eventMetrics(tx: Transaction, period: MetricPeriod, issues: Set<MetricIssue>): Promise<Pick<MetricOutput, 'events' | 'artists'>> {
  const programs = boundedMetricRows(await findMetricPrograms(tx, period));
  if (programs.length === 0) return { events: [], artists: [] };
  const eventIds = programs.map(({ id }) => id);
  const stats = new Map(programs.map(({ id, name }) => [id, { name, bookings: 0, resolved: 0, noShows: 0, arrivals: 0, revenue: 0n }]));
  for (const { specialEventId, status, _count } of await findBookingOutcomes(tx, eventIds, period.end)) {
    const event = stats.get(specialEventId)!;
    event.bookings += _count._all;
    if (status === 'NO_SHOW') event.noShows += _count._all;
    if (status === 'NO_SHOW' || status === 'ARRIVED' || status === 'PARTIALLY_ARRIVED') event.resolved += _count._all;
  }
  if (programs.some(({ id, endsAt }) => {
    const { bookings, resolved } = stats.get(id)!;
    return endsAt < period.end && bookings !== resolved;
  })) issues.add('BOOKING_OUTCOMES_UNRESOLVED');
  for (const { eventId, arrivals } of await findEventArrivals(tx, eventIds, period.end)) {
    stats.get(eventId)!.arrivals = Number(arrivals);
  }

  const { movements, missing } = await readRecordedMoney(tx, {
    from: period.start.toISOString(), to: period.end.toISOString(), groupBy: 'day',
  });
  if (missing) issues.add('EVENT_REVENUE_EVIDENCE_MISSING');
  const itemOrders = [...new Set(movements.filter(({ source }) => source === 'ORDER_ITEMS').map(({ orderId }) => orderId))];
  const eventsByOrder = new Map<number, Set<number>>();
  for (const link of boundedMetricRows(await findEventOrderLinks(tx, itemOrders))) {
    if (link.orderId === null) continue;
    const ids = eventsByOrder.get(link.orderId) ?? new Set<number>();
    ids.add(link.checkIn.attendance.specialEventId);
    eventsByOrder.set(link.orderId, ids);
  }
  for (const movement of movements) {
    let eventId = movement.eventId;
    if (movement.source === 'ORDER_ITEMS') {
      const ids = eventsByOrder.get(movement.orderId);
      if (!ids) continue;
      // TODO: Use the direct order-to-event attribution when POS supplies it.
      if (ids.size > 1) {
        if ([...ids].some((id) => stats.has(id))) issues.add('EVENT_ORDER_ATTRIBUTION_AMBIGUOUS');
        continue;
      }
      eventId = ids.values().next().value ?? null;
    }
    if (eventId === null) continue;
    const event = stats.get(eventId);
    if (!event) continue;
    const amount = BigInt(movement.amount);
    if (movement.kind === 'REFUND') event.revenue -= amount;
    else event.revenue += amount;
  }

  const byArtist = new Map<number, { name: string; programIds: Set<number> }>();
  for (const { artist, scheduleSlot } of boundedMetricRows(await findEventArtists(tx, eventIds))) {
    const entry = byArtist.get(artist.id) ?? { name: artist.stageName, programIds: new Set<number>() };
    entry.programIds.add(scheduleSlot.scheduleVersion.programId);
    byArtist.set(artist.id, entry);
  }
  const artists = [...byArtist.entries()].toSorted(([idA, a], [idB, b]) => a.name.localeCompare(b.name) || idA - idB)
    .map(([, { name, programIds }]) => {
      let attendance = 0;
      let revenue = 0n;
      for (const id of programIds) {
        const event = stats.get(id)!;
        attendance += event.arrivals;
        revenue += event.revenue;
      }
      return { name, events: programIds.size, attendance, revenue: Number(revenue) };
    });
  const events = [...stats.values()].map(({ name, bookings, arrivals, noShows, resolved, revenue }) => {
    let noShowRate = 0;
    if (resolved > 0) noShowRate = noShows / resolved;
    return { name, bookings, arrivals, noShowRate, revenue: Number(revenue) };
  });
  return { events, artists };
}
