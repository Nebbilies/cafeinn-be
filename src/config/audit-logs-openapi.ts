import { z } from 'zod';
import { MAX_SIGNED_BIGINT_DECIMAL } from '../common/constants/database-limits.constants.ts';
import { AUDIT_READ_PERMISSION } from '../common/constants/permissions.constants.ts';
import { paginatedResponse, paginationParameters } from '../common/pagination.ts';
import { auditDetailOutput, auditFilters, auditId, auditOutput } from '../modules/audit-logs/audit-logs.schema.ts';
import { MAX_AUDIT_EXPORT_ROWS } from '../modules/audit-logs/constants/audit-logs.constants.ts';

const errorOutput = z.strictObject({ error: z.strictObject({ code: z.string(), message: z.string() }) });
const operation = { tags: ['Audit logs'], security: [{ staffCookie: [] }] };

function jsonResponse(description: string, schema: z.ZodType = errorOutput) {
  return { description, content: { 'application/json': {
    schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'output' }),
  } } };
}

const queryDescriptions = {
  from: 'Inclusive timestamp with UTC offset, up to millisecond precision.',
  to: 'Exclusive timestamp with UTC offset, after from.',
  employeeId: 'Filter by actor ID.',
  action: 'Filter by audit action.',
  entityType: 'Filter by recorded entity type.',
  entityId: 'Match the recorded numeric entity reference exactly.',
  sort: 'Order by occurrence time and audit ID in the same direction.',
  page: 'One-based page number.',
  pageSize: 'Number of audit rows per page.',
};

function queryParameters<T extends Partial<Record<keyof typeof queryDescriptions, z.ZodType>>>(shape: T) {
  return Object.entries(shape).map(([name, schema]) => ({
    in: 'query',
    name,
    description: queryDescriptions[name as keyof typeof queryDescriptions],
    required: false,
    schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' }),
  }));
}

const errors = {
  400: jsonResponse('INVALID_INPUT'),
  401: jsonResponse('SESSION_REQUIRED'),
  403: jsonResponse(`FORBIDDEN: requires ${AUDIT_READ_PERMISSION}.`),
};

export const auditLogPaths = {
  '/api/v1/audit-logs': {
    get: {
      ...operation,
      summary: 'List operational audit records',
      parameters: queryParameters({ ...auditFilters, ...paginationParameters }),
      responses: { 200: jsonResponse('Filtered audit page.', paginatedResponse(auditOutput)), ...errors },
    },
  },
  '/api/v1/audit-logs/export': {
    get: {
      ...operation,
      summary: 'Export filtered audit records',
      description: `Export up to ${MAX_AUDIT_EXPORT_ROWS} records and append an audit entry.`,
      parameters: queryParameters(auditFilters),
      responses: {
        200: {
          description: 'CSV attachment with the allowed audit list fields.',
          headers: { 'Content-Disposition': { schema: { type: 'string' }, example: 'attachment; filename="audit-logs.csv"' } },
          content: { 'text/csv': { schema: { type: 'string' } } },
        },
        ...errors,
        422: jsonResponse('AUDIT_EXPORT_TOO_LARGE'),
      },
    },
  },
  '/api/v1/audit-logs/{id}': {
    get: {
      ...operation,
      summary: 'Read an audit record and its approved details',
      description: 'Returns approved action details and IDs of related orders, transactions and shifts when they can be resolved. Refund transaction references include the original collection and its receiving shift.',
      parameters: [{
        in: 'path', name: 'id', required: true,
        description: `Positive decimal audit ID, at most ${MAX_SIGNED_BIGINT_DECIMAL}.`,
        schema: z.toJSONSchema(auditId, { target: 'openapi-3.0', io: 'input' }),
      }],
      responses: { 200: jsonResponse('Audit detail.', auditDetailOutput), ...errors, 404: jsonResponse('AUDIT_LOG_NOT_FOUND') },
    },
  },
};
