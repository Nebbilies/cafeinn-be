import { z } from 'zod';
import { paginationParameters } from '../common/pagination.ts';
import { collectionFilters, collectionReportOutput } from '../modules/collection-refunds/collection-refunds.schema.ts';
import { MAX_REPORT_DAYS, MAX_REPORT_ROWS } from '../modules/collection-refunds/constants/collection-refunds.constants.ts';

const apiError = z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string() }) });

function jsonResponse(description: string, schema: z.ZodType = apiError) {
  return { description, content: { 'application/json': {
    schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'output' }),
  } } };
}

const descriptions = {
  from: 'Inclusive ISO timestamp with UTC offset.',
  to: `Exclusive ISO timestamp with UTC offset. Period length is at most ${MAX_REPORT_DAYS} days.`,
  groupBy: 'Bucket size in Asia/Ho_Chi_Minh.',
  method: 'Actual collection or refund method.',
  source: 'Attribution from the original payment allocation.',
  eventId: 'Only surcharge movements for this event.',
  shiftId: 'Actual collection or refund shift ID.',
  orderId: 'Exact original order ID.',
  page: 'One-based page number.',
  pageSize: 'Reconciliation rows per page.',
};

function parameters(shape: Partial<Record<keyof typeof descriptions, z.ZodType>>) {
  return Object.entries(shape).map(([name, schema]) => ({
    in: 'query', name,
    description: descriptions[name as keyof typeof descriptions],
    required: name === 'from' || name === 'to',
    schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' }),
  }));
}

const operation = { tags: ['Collection and refund reports'], security: [{ staffCookie: [] }] };
const errors = {
  400: jsonResponse('INVALID_INPUT'),
  401: jsonResponse('SESSION_REQUIRED'),
  403: jsonResponse('FORBIDDEN'),
  422: jsonResponse(`COLLECTION_REPORT_TOO_LARGE: limit of ${MAX_REPORT_ROWS} movements.`),
};

export const collectionRefundPaths = {
  '/api/v1/collection-refund-reports': {
    get: {
      ...operation,
      summary: 'Read BM27 collection and refund reconciliation and totals',
      description: 'Requires reports.read. Amounts use decimal strings in VND. Missing evidence produces a partial report with issues.',
      parameters: parameters({ ...collectionFilters, ...paginationParameters }),
      responses: {
        200: jsonResponse('Filtered reconciliation and report totals.', collectionReportOutput),
        ...errors,
      },
    },
  },
  '/api/v1/collection-refund-reports/export': {
    get: {
      ...operation,
      summary: 'Export BM27 movements and record the export',
      description: 'Requires reports.read. The CSV has a REPORT evidence row followed by matching MOVEMENT rows.',
      parameters: parameters(collectionFilters),
      responses: {
        200: {
          description: 'CSV reconciliation attachment.',
          headers: { 'Content-Disposition': {
            schema: { type: 'string' }, example: 'attachment; filename="collection-refund-report.csv"',
          } },
          content: { 'text/csv': { schema: { type: 'string' } } },
        },
        ...errors,
      },
    },
  },
};
