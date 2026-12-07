import { REPORTS_READ_PERMISSION } from '../../common/constants/permissions.constants.ts';
import { MILLISECONDS_PER_MINUTE } from '../../common/constants/time.constants.ts';
import { transaction } from '../../database/transaction.ts';
import { authorize } from '../auth/auth.service.ts';
import { cashShiftMetrics } from './cash-shift-metrics.ts';
import { eventMetrics } from './event-metrics.ts';
import { findMetricRooms, findPreparationStats, findRoomUse } from './operational-metrics.repository.ts';
import type { MetricIssue, MetricOutput, MetricQuery } from './operational-metrics.schema.ts';
import { boundedMetricRows } from './utils/metric-limits.ts';
import { roomUtilization } from './utils/room-utilization.ts';

export async function readOperationalMetrics(token: string, query: MetricQuery): Promise<MetricOutput> {
  await transaction((tx) => authorize(tx, token, REPORTS_READ_PERMISSION));
  const start = new Date(query.from);
  const end = new Date(Math.min(Date.parse(query.to) + 1, Date.now()));
  if (end <= start) {
    return { averagePreparationMinutes: null, events: [], roomUtilization: [], artists: [], shifts: [], dataStatus: 'COMPLETE', issues: [] };
  }
  const period = { start, end };
  return transaction(async (tx) => {
    const issues = new Set<MetricIssue>();
    const preparation = await findPreparationStats(tx, period);
    if (Number(preparation.missing) > 0) issues.add('PREPARATION_EVENTS_MISSING');
    const samples = Number(preparation.samples);
    let averagePreparationMinutes: number | null = null;
    if (samples > 0) averagePreparationMinutes = Number(preparation.microseconds) / samples / (MILLISECONDS_PER_MINUTE * 1_000);
    const { events, artists } = await eventMetrics(tx, period, issues);
    const rooms = boundedMetricRows(await findMetricRooms(tx, period));
    const rentals = boundedMetricRows(await findRoomUse(tx, rooms.map(({ id }) => id), period));
    const usage = roomUtilization(rooms, rentals, period);
    const shifts = await cashShiftMetrics(tx, period, issues);
    let dataStatus: MetricOutput['dataStatus'] = 'COMPLETE';
    if (issues.size > 0) dataStatus = 'MISSING_DATA';
    return { averagePreparationMinutes, events, roomUtilization: usage, artists, shifts, dataStatus, issues: [...issues] };
  }, 'RepeatableRead');
}
