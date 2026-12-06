import { VIETNAM_OFFSET_MS } from '../../common/constants/time.constants.ts';
import type { Movement } from './collection-refunds.repository.ts';
import { reportSources, type CollectionFilters } from './collection-refunds.schema.ts';

const periodLength = { day: 10, month: 7, year: 4 } as const;

function localPeriod(date: Date, groupBy: CollectionFilters['groupBy']) {
  return new Date(date.getTime() + VIETNAM_OFFSET_MS).toISOString().slice(0, periodLength[groupBy]);
}

function averageVnd(total: bigint, count: number) {
  if (count === 0) return '0.00';
  const divisor = BigInt(count);
  const hundredths = (total * 100n + divisor / 2n) / divisor;
  return `${hundredths / 100n}.${String(hundredths % 100n).padStart(2, '0')}`;
}

function totals(collected: bigint, refunded: bigint) {
  return { collected: String(collected), refunded: String(refunded), net: String(collected - refunded) };
}

function summarize(rows: readonly Movement[], cutoff: Date) {
  const bySource = new Map(reportSources.map((source) => [source, { collected: 0n, refunded: 0n }]));
  const orders = new Map<number, 'FULL' | 'PARTIAL' | 'UNKNOWN'>();
  let collected = 0n;
  let refunded = 0n;
  for (const row of rows) {
    const value = BigInt(row.amount);
    const source = bySource.get(row.source)!;
    if (row.kind === 'REFUND') {
      refunded += value;
      source.refunded += value;
      continue;
    }
    collected += value;
    source.collected += value;
    if (row.settledAt && row.settledAt < cutoff) orders.set(row.orderId, 'FULL');
    else if (row.unknownSince && row.unknownSince < cutoff) orders.set(row.orderId, 'UNKNOWN');
    else orders.set(row.orderId, 'PARTIAL');
  }
  const counts = { FULL: 0, PARTIAL: 0, UNKNOWN: 0 };
  for (const status of orders.values()) counts[status]++;
  return {
    ...totals(collected, refunded),
    orderCount: orders.size,
    fullyCollectedOrderCount: counts.FULL,
    partiallyCollectedOrderCount: counts.PARTIAL,
    unclassifiedOrderCount: counts.UNKNOWN,
    averagePayment: averageVnd(collected, orders.size),
    sources: reportSources.map((source) => {
      const amounts = bySource.get(source)!;
      return { source, ...totals(amounts.collected, amounts.refunded) };
    }),
  };
}

function periodEnd(period: string, groupBy: CollectionFilters['groupBy'], reportEnd: Date) {
  const parts = period.split('-').map(Number);
  const [year, month = 1, day = 1] = parts;
  const end = new Date(Date.UTC(year, month - 1, day));
  if (groupBy === 'year') end.setUTCFullYear(year + 1);
  else if (groupBy === 'month') end.setUTCMonth(month);
  else end.setUTCDate(day + 1);
  return new Date(Math.min(reportEnd.getTime(), end.getTime() - VIETNAM_OFFSET_MS));
}

export function movementSummary(movements: readonly Movement[], filters: CollectionFilters, missing: boolean) {
  const reportEnd = new Date(filters.to);
  const groups = new Map<string, Movement[]>();
  for (const row of movements) {
    const period = localPeriod(row.occurredAt, filters.groupBy);
    const group = groups.get(period);
    if (group) group.push(row);
    else groups.set(period, [row]);
  }
  const summary = summarize(movements, reportEnd);
  const buckets = [...groups.entries()].toSorted(([a], [b]) => a.localeCompare(b)).map(([period, rows]) => ({
    period,
    ...summarize(rows, periodEnd(period, filters.groupBy, reportEnd)),
  }));
  const issues: ('MOVEMENT_EVIDENCE_MISSING' | 'ORDER_SETTLEMENT_EVIDENCE_MISSING')[] = [];
  if (missing) issues.push('MOVEMENT_EVIDENCE_MISSING');
  if (summary.unclassifiedOrderCount || buckets.some((bucket) => bucket.unclassifiedOrderCount > 0)) {
    issues.push('ORDER_SETTLEMENT_EVIDENCE_MISSING');
  }
  return { summary, buckets, issues, dataStatus: issues.length ? 'MISSING_DATA' as const : 'COMPLETE' as const };
}
