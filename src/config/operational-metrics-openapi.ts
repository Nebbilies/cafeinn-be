import { z } from 'zod';
import { MAX_METRIC_DAYS } from '../modules/operational-metrics/operational-metrics.constants.ts';
import { metricParameters, metricsOutput } from '../modules/operational-metrics/operational-metrics.schema.ts';

const errorOutput = z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string() }) });

function jsonResponse(description: string, schema: z.ZodType = errorOutput) {
  return { description, content: { 'application/json': {
    schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'output' }),
  } } };
}

export const operationalMetricPaths = {
  '/api/v1/reports/operational-metrics': {
    get: {
      tags: ['Operational metrics'],
      security: [{ staffCookie: [] }],
      summary: 'Read preparation, attendance, room, artist and cashier metrics',
      description: [
        'Requires reports.read. Rates are fractions. Detected evidence gaps return MISSING_DATA with issue codes.',
        'Event rows include attributable collections and refunds by transaction time. Cancelled special events appear only when a check-in was recorded before the report cutoff. They do not contribute to artist rows.',
        'Events outside the requested start-date range contribute revenue to event and assigned artist rows with zero counts and attendance for those events.',
        'Room utilization includes rooms whose lifetimes overlap the report period and uses the 07:00–23:00 Vietnam opening window.',
      ].join(' '),
      parameters: Object.entries(metricParameters).map(([name, schema]) => ({
        in: 'query', name, required: true,
        description: `Inclusive ISO timestamp with UTC offset. Period length is at most ${MAX_METRIC_DAYS} days.`,
        schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' }),
      })),
      responses: {
        200: jsonResponse('Operational metrics and evidence status.', metricsOutput),
        400: jsonResponse('INVALID_INPUT'),
        401: jsonResponse('SESSION_REQUIRED'),
        403: jsonResponse('FORBIDDEN'),
        422: jsonResponse('OPERATIONAL_METRICS_TOO_LARGE or COLLECTION_REPORT_TOO_LARGE.'),
      },
    },
  },
};
