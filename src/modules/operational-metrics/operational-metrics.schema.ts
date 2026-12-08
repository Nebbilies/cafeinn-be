import { z } from 'zod';
import { MILLISECONDS_PER_DAY } from '../../common/constants/time.constants.ts';
import { instant } from '../../common/schemas/instant.schema.ts';
import { MAX_METRIC_DAYS, METRIC_ISSUES } from './operational-metrics.constants.ts';

export const metricParameters = { from: instant, to: instant };
export const metricQuery = z.strictObject(metricParameters).refine(({ from, to }) => {
  const duration = Date.parse(to) - Date.parse(from) + 1;
  return duration > 0 && duration <= MAX_METRIC_DAYS * MILLISECONDS_PER_DAY;
}, { path: ['to'], message: `Use a period of at most ${MAX_METRIC_DAYS} days.` });

export const metricsOutput = z.strictObject({
  averagePreparationMinutes: z.number().nullable(),
  events: z.array(z.strictObject({
    name: z.string(), bookings: z.int().nonnegative(), arrivals: z.int().nonnegative(),
    noShowRate: z.number().min(0).max(1), revenue: z.int(),
  })),
  roomUtilization: z.array(z.strictObject({ room: z.string(), slot: z.string(), utilizationRate: z.number().min(0).max(1) })),
  artists: z.array(z.strictObject({ name: z.string(), events: z.int().nonnegative(), attendance: z.int().nonnegative(), revenue: z.int() })),
  shifts: z.array(z.strictObject({ shiftId: z.int(), countedCash: z.int(), expectedCash: z.int(), explanation: z.string().nullable() })),
  dataStatus: z.enum(['COMPLETE', 'MISSING_DATA']),
  issues: z.array(z.enum(METRIC_ISSUES)),
});

export type MetricQuery = z.output<typeof metricQuery>;
export type MetricOutput = z.output<typeof metricsOutput>;
export type MetricIssue = typeof METRIC_ISSUES[number];
export type MetricPeriod = { start: Date; end: Date };
