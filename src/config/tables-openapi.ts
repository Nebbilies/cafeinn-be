import { z } from 'zod';
import { paginatedResponse, paginationParameters } from '../common/pagination.ts';
import {
  AREA_KINDS,
  AREA_STATUSES,
  MAX_AREA_ID,
} from '../modules/tables/service-areas.constants.ts';
import { areaListParameters } from '../modules/tables/service-areas.schema.ts';

const areaOutput = z.object({
  id: z.int(),
  name: z.string(),
  kind: z.enum(AREA_KINDS),
  status: z.enum(AREA_STATUSES),
  tableCount: z.int().min(0),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

const error = z.object({ error: z.object({ code: z.string(), message: z.string() }) });

const areaListQueryDescriptions = {
  page: 'One-based page number.',
  pageSize: 'Number of service areas per page.',
  search: 'Partial service-area name.',
  kind: 'Filter by area kind (REGULAR or ACOUSTIC).',
  status: 'Filter by configuration status (ACTIVE or INACTIVE).',
  sort: 'Sort by ID or name. Equal names are ordered by ascending area ID.',
};

function content(schema: z.ZodType) {
  return {
    'application/json': {
      schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' }),
    },
  };
}

function readOperation(
  summary: string,
  options: { output?: z.ZodType; errors?: number[] },
) {
  const responses: Record<number, unknown> = {
    200: { description: summary, ...(options.output && { content: content(options.output) }) },
  };
  const descriptions: Record<number, string> = {
    400: 'Invalid input or query parameters.',
    401: 'Authentication session required or expired.',
    404: 'Service area not found.',
  };
  for (const code of options.errors ?? []) {
    responses[code] = { description: descriptions[code], content: content(error) };
  }
  return {
    tags: ['Tables'],
    summary,
    security: [{ staffCookie: [] }],
    responses,
  };
}

export const tablePaths = {
  '/api/v1/areas': {
    get: {
      ...readOperation('List service areas for any authenticated staff member', {
        output: paginatedResponse(areaOutput),
        errors: [400, 401],
      }),
      description:
        'Search, filter, and page the service-area directory. This is the only program-area options contract: request kind=ACOUSTIC and status=ACTIVE.',
      parameters: Object.entries({
        ...paginationParameters,
        ...areaListParameters,
      }).map(([name, schema]) => ({
        in: 'query',
        name,
        description:
          areaListQueryDescriptions[name as keyof typeof areaListQueryDescriptions],
        required: false,
        schema: z.toJSONSchema(schema, { target: 'openapi-3.0' }),
      })),
    },
  },
  '/api/v1/areas/{id}': {
    get: {
      ...readOperation('Read one service area with its live table count', {
        output: areaOutput,
        errors: [400, 401, 404],
      }),
      description:
        'Returns a non-deleted service area. Soft-deleted areas are treated as absent.',
      parameters: [
        {
          in: 'path',
          name: 'id',
          required: true,
          schema: { type: 'integer', minimum: 1, maximum: MAX_AREA_ID },
        },
      ],
    },
  },
};
