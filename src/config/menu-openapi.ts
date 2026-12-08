import { z } from 'zod';
import { paginatedResponse, paginationParameters } from '../common/pagination.ts';
import { createCategory, createItem, maxMenuId, maxMenuPrice, menuStatuses, patchCategory, patchItem, patchItemStatus } from '../modules/menu/menu.schema.ts';

const id = z.int().min(1).max(maxMenuId);
const status = z.enum(menuStatuses);
const option = z.object({ id, name: z.string() });
const record = option.extend({ code: z.string(), description: z.string().nullable(), createdAt: z.iso.datetime(), updatedAt: z.iso.datetime() });
const category = record.extend({ itemCount: z.int().min(0) });
const item = record.extend({ categoryId: id, category: option, unitPrice: z.int().min(0).max(maxMenuPrice), status, hasOrderHistory: z.boolean() });
const history = z.object({
  id: z.string(), createdAt: z.iso.datetime(), employeeId: id.nullable(), employeeName: z.string().nullable(), before: status, after: status,
});
const error = z.object({ error: z.object({ code: z.string(), message: z.string() }) });
const list = { ...paginationParameters, search: z.string().max(100), sort: z.enum(['name.asc', 'name.desc', 'id.asc']).default('name.asc') };

function content(schema: z.ZodType, io: 'input' | 'output' = 'output') {
  return { 'application/json': { schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io }) } };
}

function operation(summary: string, options: {
  permission?: string;
  pathId?: boolean;
  query?: Record<string, z.ZodType>;
  input?: z.ZodType;
  output?: z.ZodType;
  status?: number;
  conflict?: string;
}) {
  const parameters = Object.entries(options.query ?? {}).map(([name, schema]) => ({
    name, in: 'query', required: false, schema: z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' }),
  }));
  if (options.pathId) parameters.unshift({ name: 'id', in: 'path', required: true, schema: z.toJSONSchema(id, { target: 'openapi-3.0' }) });
  return {
    tags: ['Menu'], summary,
    description: `Requires ${options.permission ?? 'menu.manage'}.`,
    security: [{ staffCookie: [] }],
    ...(parameters.length > 0 && { parameters }),
    ...(options.input && { requestBody: { required: true, content: content(options.input, 'input') } }),
    responses: {
      [options.status ?? 200]: { description: summary, ...(options.output && { content: content(options.output) }) },
      ...(parameters.length > 0 || options.input ? { '400': { description: 'Invalid input.', content: content(error) } } : {}),
      '401': { description: 'Staff session required.', content: content(error) },
      '403': { description: 'Permission, transition, or origin rejected.', content: content(error) },
      ...(options.pathId || options.input === createItem ? { '404': { description: 'Menu item or category is unavailable.', content: content(error) } } : {}),
      ...(options.conflict && { '409': { description: options.conflict, content: content(error) } }),
    },
  };
}

const both = 'menu.manage or menu.status';
const pathId = true;

export const menuPaths = {
  '/api/v1/menu/categories': {
    get: operation('List categories', { query: { ...list, hasItems: z.enum(['true', 'false']) }, output: paginatedResponse(category) }),
    post: operation('Create category', { input: createCategory, output: category, status: 201, conflict: 'The category name is reserved.' }),
  },
  '/api/v1/menu/categories/options': {
    get: operation('List live category options', { output: z.array(option), permission: both }),
  },
  '/api/v1/menu/categories/{id}': {
    get: operation('View category', { pathId, output: category }),
    patch: operation('Edit category', { pathId, input: patchCategory.meta({ minProperties: 1 }), output: category, conflict: 'The category name is reserved.' }),
    delete: operation('Delete category', { pathId, status: 204, conflict: 'The category has active dishes or order history.' }),
  },
  '/api/v1/menu/items': {
    get: operation('List menu items', { query: { ...list, categoryId: id, status }, output: paginatedResponse(item), permission: both }),
    post: operation('Create menu item', { input: createItem, output: item, status: 201 }),
  },
  '/api/v1/menu/items/{id}': {
    get: operation('View menu item', { pathId, output: item }),
    patch: operation('Edit menu item and current sale price', { pathId, input: patchItem.meta({ minProperties: 1 }), output: item }),
    delete: operation('Delete menu item', { pathId, status: 204, conflict: 'An order already references the item.' }),
  },
  '/api/v1/menu/items/{id}/status': {
    patch: operation('Change menu item status', { pathId, input: patchItemStatus, output: item,
      permission: 'menu.manage for all transitions, or menu.status to switch between Available and Out of stock' }),
  },
  '/api/v1/menu/items/{id}/status-history': {
    get: operation('List menu item status history', { pathId, query: paginationParameters, output: paginatedResponse(history) }),
  },
};
