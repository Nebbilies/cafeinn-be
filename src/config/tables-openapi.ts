import { z } from 'zod';
import { paginatedResponse, paginationParameters } from '../common/pagination.ts';
import {
  AREA_KINDS,
  AREA_STATUSES,
  MAX_AREA_ID,
  TABLES_MANAGE_PERMISSION,
} from '../modules/tables/service-areas.constants.ts';
import {
  areaListParameters,
  createServiceArea,
  patchServiceArea,
} from '../modules/tables/service-areas.schema.ts';
import {
  MAX_TABLE_ID,
  TABLE_OCCUPANCIES,
  TABLE_OCCUPANCY_PERMISSIONS,
  TABLE_STATUSES,
} from '../modules/tables/dining-tables.constants.ts';
import {
  createDiningTable,
  diningTableListParameters,
  patchDiningTable,
} from '../modules/tables/dining-tables.schema.ts';

const areaOutput = z.object({
  id: z.int(),
  name: z.string(),
  kind: z.enum(AREA_KINDS),
  status: z.enum(AREA_STATUSES),
  tableCount: z.int().min(0),
  createdAt: z.iso.datetime(),
  updatedAt: z.iso.datetime(),
});

const diningTableOutput = z.object({
  id: z.int(),
  areaId: z.int(),
  areaName: z.string(),
  areaStatus: z.enum(AREA_STATUSES),
  code: z.string(),
  seats: z.int().min(1).max(255),
  status: z.enum(TABLE_STATUSES),
  occupancy: z.enum(TABLE_OCCUPANCIES),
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

const diningTableListQueryDescriptions = {
  page: 'One-based page number.',
  pageSize: 'Number of dining tables per page.',
  search: 'Partial dining-table code.',
  areaId: 'Filter by service-area ID.',
  status: 'Filter by configuration status (ACTIVE or INACTIVE).',
  occupancy: 'Filter by occupancy (VACANT or OCCUPIED).',
  sort: 'Sort by ID, code, or seat count. Equal values are ordered by ascending table ID.',
};

/** Query strings arrive as text; the runtime schema coerces them to IDs. */
const diningTableListParametersForDocs = {
  ...diningTableListParameters,
  areaId: z.int().min(1).max(MAX_AREA_ID),
};

function content(schema: z.ZodType, io: 'input' | 'output' = 'output') {
  return {
    'application/json': {
      schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io }),
    },
  };
}

type OperationOptions = {
  input?: z.ZodType;
  output?: z.ZodType;
  status?: number;
  id?: boolean;
  errors?: number[];
};

const areaErrorDescriptions: Record<number, string> = {
  400: 'Invalid input or query parameters.',
  401: 'Authentication session required or expired.',
  403: `Origin rejected or missing ${TABLES_MANAGE_PERMISSION} permission.`,
  404: 'Service area not found.',
  409: 'Duplicate area name, active dependency conflict, or program reference conflict.',
};

const tableErrorDescriptions: Record<number, string> = {
  400: 'Invalid input or query parameters.',
  401: 'Authentication session required or expired.',
  403: `Origin rejected or missing ${TABLES_MANAGE_PERMISSION} permission.`,
  404: 'Dining table not found.',
  409: 'Duplicate table code, table is occupied, table has an open order, or a concurrent move changed the table area (TABLE_AREA_CHANGED).',
  422: 'Target service area is missing, deleted, or inactive.',
};

const tableOccupyErrorDescriptions: Record<number, string> = {
  400: 'Invalid table identifier.',
  401: 'Authentication session required or expired.',
  403: `Origin rejected or missing ${TABLE_OCCUPANCY_PERMISSIONS.join(' or ')} permission.`,
  404: 'Dining table not found.',
  409: 'Dining table is already occupied (TABLE_OCCUPIED).',
  422: 'Dining table or its service area is inactive or unavailable (TABLE_UNAVAILABLE or AREA_UNAVAILABLE).',
};

const tableReleaseErrorDescriptions: Record<number, string> = {
  400: 'Invalid table identifier.',
  401: 'Authentication session required or expired.',
  403: `Origin rejected or missing ${TABLE_OCCUPANCY_PERMISSIONS.join(' or ')} permission.`,
  404: 'Dining table not found.',
  409: 'Dining table is not occupied (TABLE_NOT_OCCUPIED), has an open order (TABLE_HAS_OPEN_ORDER), or has unserved items in a non-cancelled order (TABLE_HAS_UNSERVED_ITEMS).',
};

function tablesOperation(
  summary: string,
  descriptions: Record<number, string>,
  maxId: number,
  options: OperationOptions,
) {
  const responses: Record<number, unknown> = {
    [options.status ?? 200]: {
      description: summary,
      ...(options.output && { content: content(options.output, 'output') }),
    },
  };
  for (const code of options.errors ?? []) {
    responses[code] = { description: descriptions[code], content: content(error) };
  }
  return {
    tags: ['Tables'],
    summary,
    security: [{ staffCookie: [] }],
    responses,
    ...(options.id && {
      parameters: [
        {
          in: 'path',
          name: 'id',
          required: true,
          schema: { type: 'integer', minimum: 1, maximum: maxId },
        },
      ],
    }),
    ...(options.input && {
      requestBody: { required: true, content: content(options.input, 'input') },
    }),
  };
}

function areaOperation(summary: string, options: OperationOptions) {
  return tablesOperation(summary, areaErrorDescriptions, MAX_AREA_ID, options);
}

function tableMutationOperation(summary: string, options: OperationOptions) {
  return tablesOperation(summary, tableErrorDescriptions, MAX_TABLE_ID, options);
}

function readOperation(
  summary: string,
  options: { output: z.ZodType; errors: number[] },
) {
  const responses: Record<number, unknown> = {
    200: { description: summary, content: content(options.output, 'output') },
  };
  const descriptions: Record<number, string> = {
    400: 'Invalid input or query parameters.',
    401: 'Authentication session required or expired.',
    403: 'Missing tables.manage or sales.manage permission.',
    404: 'Resource not found.',
  };
  for (const code of options.errors) {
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
      ...areaOperation('List service areas for any authenticated staff member', {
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
    post: {
      ...areaOperation(`Create a service area (${TABLES_MANAGE_PERMISSION})`, {
        input: createServiceArea,
        output: areaOutput,
        status: 201,
        errors: [400, 401, 403, 409],
      }),
      description:
        'Creates a service area with a globally unique trimmed name, kind, and status (defaults to ACTIVE).',
    },
  },
  '/api/v1/areas/{id}': {
    get: {
      ...areaOperation('Read one service area with its live table count', {
        id: true,
        output: areaOutput,
        errors: [400, 401, 404],
      }),
      description:
        'Returns a non-deleted service area. Soft-deleted areas are treated as absent.',
    },
    patch: {
      ...areaOperation(`Update a service area (${TABLES_MANAGE_PERMISSION})`, {
        id: true,
        input: patchServiceArea.meta({ minProperties: 1 }),
        output: areaOutput,
        errors: [400, 401, 403, 404, 409],
      }),
      description:
        'Renames a service area, changes its kind when no program references it, or updates its status without cascading table status.',
    },
    delete: {
      ...tablesOperation(
        `Soft-delete an unused service area (${TABLES_MANAGE_PERMISSION})`,
        {
          ...areaErrorDescriptions,
          409: 'Service area has live tables (AREA_HAS_TABLES), ongoing or future non-cancelled programs (AREA_HAS_ACTIVE_PROGRAMS), or event booking history including cancelled bookings (AREA_HAS_BOOKINGS).',
        },
        MAX_AREA_ID,
        { id: true, status: 204, errors: [400, 401, 403, 404, 409] },
      ),
      description:
        'Marks the area INACTIVE with deletedAt when it has no live tables, no ongoing or future non-cancelled programs, and no event bookings. Preserves the name as reserved and provides no restore endpoint.',
    },
  },
  '/api/v1/tables': {
    get: {
      ...readOperation('List dining tables', {
        output: paginatedResponse(diningTableOutput),
        errors: [400, 401, 403],
      }),
      description:
        'Search, filter, and page the dining-table directory. Requires the tables.manage or sales.manage permission. Each table carries its area name and area status as flat fields; there is no coordinate or layout data.',
      parameters: Object.entries({
        ...paginationParameters,
        ...diningTableListParametersForDocs,
      }).map(([name, schema]) => ({
        in: 'query',
        name,
        description:
          diningTableListQueryDescriptions[
            name as keyof typeof diningTableListQueryDescriptions
          ],
        required: false,
        schema: z.toJSONSchema(schema, { target: 'openapi-3.0' }),
      })),
    },
    post: {
      ...tableMutationOperation(`Create a dining table (${TABLES_MANAGE_PERMISSION})`, {
        input: createDiningTable,
        output: diningTableOutput,
        status: 201,
        errors: [400, 401, 403, 409, 422],
      }),
      description:
        'Creates a dining table in a non-deleted ACTIVE service area with a globally unique uppercase code, integer seat count (1-255), status (defaults to ACTIVE), and VACANT occupancy.',
    },
  },
  '/api/v1/tables/{id}': {
    get: {
      ...readOperation('Read one dining table', {
        output: diningTableOutput,
        errors: [400, 401, 403, 404],
      }),
      description:
        'Returns a non-deleted dining table with its area identity and serviceability context. Requires the tables.manage or sales.manage permission. Soft-deleted tables are treated as absent.',
      parameters: [
        {
          in: 'path',
          name: 'id',
          required: true,
          schema: { type: 'integer', minimum: 1, maximum: MAX_TABLE_ID },
        },
      ],
    },
    patch: {
      ...tableMutationOperation(`Update a dining table (${TABLES_MANAGE_PERMISSION})`, {
        id: true,
        input: patchDiningTable.meta({ minProperties: 1 }),
        output: diningTableOutput,
        errors: [400, 401, 403, 404, 409, 422],
      }),
      description:
        'Updates a VACANT dining table with no OPEN order. Moving or activating a table requires a non-deleted ACTIVE target area.',
    },
    delete: {
      ...tableMutationOperation(`Soft-delete a dining table (${TABLES_MANAGE_PERMISSION})`, {
        id: true,
        status: 204,
        errors: [400, 401, 403, 404, 409],
      }),
      description:
        'Marks a VACANT dining table with no OPEN order INACTIVE and soft-deleted, hiding it from normal operations while preserving its reserved code and historical orders. Provides no restore endpoint.',
    },
  },
  '/api/v1/tables/{id}/occupy': {
    post: {
      ...tablesOperation(
        `Occupy a serviceable vacant dining table (${TABLE_OCCUPANCY_PERMISSIONS.join(' or ')})`,
        tableOccupyErrorDescriptions,
        MAX_TABLE_ID,
        {
          id: true,
          status: 204,
          errors: [400, 401, 403, 404, 409, 422],
        },
      ),
      description:
        'Locks the dining table and marks a serviceable VACANT table OCCUPIED, writing a RECORD_UPDATED audit. Rejects an already OCCUPIED table with 409 TABLE_OCCUPIED regardless of table or area status.',
    },
  },
  '/api/v1/tables/{id}/release': {
    post: {
      ...tablesOperation(
        `Release an occupied dining table explicitly (${TABLE_OCCUPANCY_PERMISSIONS.join(' or ')})`,
        tableReleaseErrorDescriptions,
        MAX_TABLE_ID,
        {
          id: true,
          status: 204,
          errors: [400, 401, 403, 404, 409],
        },
      ),
      description:
        'Locks the dining table and explicitly transitions an OCCUPIED table to VACANT after confirming no OPEN order and no unserved item in a non-cancelled order remain, writing a TABLE_RELEASED audit. Active table or area status is not required. Payment, order cancellation, shift closing, and elapsed time never release a table.',
    },
  },
};
